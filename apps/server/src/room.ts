import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { assessPeerUpdate, classifyPeerUpdate } from "@molat/sync";
import { canEdit, type Authorization } from "./auth.ts";
import type { DocumentStore, StoredDocument } from "./document-store.ts";
import { TokenBucket, type Rate } from "./limits.ts";
import { logEvent } from "./log.ts";
import { countLimitHit, countRejection, type Metrics } from "./metrics.ts";
import { restoreContent } from "./restore.ts";
import { WaitQueue, type WaitingUpdate } from "./wait-queue.ts";

/** Message types on the wire: a varUint tag, then the y-protocols payload. */
/**
 * Message types. `saved` is Molat's own, sent only to clients that offer the `molat.saved` subprotocol: a varuint
 * count of this connection's sync update messages (step 2 or update) that are now stored durably.
 */
export const messageType = { sync: 0, awareness: 1, queryAwareness: 3, saved: 100 } as const;

/** The subprotocol a client offers to receive `saved` messages. */
export const savedSubprotocol = "molat.saved";

/** WebSocket close codes the server uses, besides the standard ones. */
export const closeCode = {
  malformedMessage: 4400,
  authorizationExpired: 4401,
  readOnly: 4403,
  /** The change would grow the document past its size limit. Retrying it won't help. */
  documentTooLarge: 4413,
  /** Too many messages, bytes or connections: back off before reconnecting. */
  rateLimited: 4429,
  /**
   * The room can't take the update now: it would wait for state the room lacks and the room already holds as many
   * waiting updates as it keeps (256 updates or 2 MiB), or this connection already holds a quarter of that, or
   * applying it made Yjs throw. The client may retry later with
   * backoff: it resyncs (sync step 1 and 2) and sends again. 4500-4599 is the "retry later" range; names for it are
   * settled in #177.
   */
  outOfSync: 4510,
} as const;

/** Yjs threw while a stored waiting row was applied on load. */
class WaitingRowThrew extends Error {
  readonly rowId: string;
  constructor(rowId: string) {
    super(`applying waiting row ${rowId} threw`);
    this.rowId = rowId;
  }
}

/** Origin of edits a room takes in from its store, as opposed to from a peer. */
const fromStore = Symbol("from store");
/**
 * Origin of an update that waited in the room's queue and has been applied. Its bytes were stored when it was
 * queued, so applying it writes nothing more; every connection is sent what it added, its sender included.
 */
const fromWaitQueue = Symbol("from wait queue");
/** Origin of the update a restore makes. */
const restoreOrigin = Symbol("restore");
/** Presence client ids one connection may hold. y-protocols uses one per Y.Doc, so a few is plenty. */
const maxPresenceIdsPerConnection = 4;
/** Presence client ids a room remembers per actor after their connections leave. */
const maxRememberedPresenceIdsPerActor = 64;
/** Deepest nesting a presence state may have; deeper JSON is refused before it is parsed. */
const maxPresenceStateDepth = 32;
/** Longest wait between compaction attempts after failures. */
const maxCompactRetryDelayMs = 60_000;
/**
 * The most bytes one struct adds to the encoded document: an info byte, origin and right origin ids (client and
 * clock, up to 8 bytes each as varuints), and a content length. Each item split adds at most one of these.
 */
const maxStructBytes = 48;
/** How many recent updates a room keeps to answer clients just behind without an encode. */
const maxRecentUpdates = 256;
const maxRecentBytes = 1024 * 1024;
/** Default shortest time between two encodes of a whole document for sync replies. */
const defaultEncodeIntervalMs = 250;
/** Clients named across one generation's updates, which every sync request scans. */
const maxRecentClients = 1024;
/** Shortest time between two measures of a document near its size limit. */
const minMeasureIntervalMs = 1000;
/** Longest wait between retries of a closing room's flush. */
const maxCloseRetryDelayMs = 5_000;
/**
 * Most earlier requests one held request may have replaced. A replaced request costs only a counter, and an empty step 2
 * when it is released, so this is large enough for a client that sends one every 100 ms through a long stall.
 */
const maxReplacedRepliesPerPeer = 1024;
/** Default for `RoomOptions.maxHeldReplies`. */
const defaultMaxHeldReplies = 4096;
/** Longest list of saved counts a peer may wait on; past it the newest count absorbs the last entry. */
const maxPendingCounts = 256;

/** True when two buffers (or two absent buffers) hold the same bytes. */
function sameBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A room that stopped because Yjs threw (`Room.onBroken`) cannot take more work; the owner loads the document again. */
export class RoomStopped extends Error {
  constructor(documentId: string) {
    super(`room ${documentId} stopped after an update failed`);
  }
}

/** One connected client, as a room sees it. The server adapts a WebSocket to this. */
export interface Peer {
  readonly authorization: Authorization;
  send(message: Uint8Array): void;
  close(code: number, reason: string): void;
  /** True when the client asked for `saved` messages. */
  readonly wantsSavedCount?: boolean;
  /** Takes one sync reply that must be computed from the document. False answers with the full state. Unlimited when absent. */
  takeSyncComputation?(): boolean;
  /** Takes the bytes of a reply to this peer's request. False refuses it. Unlimited when absent. */
  takeReplyBytes?(bytes: number): boolean;
}

/** What durability a room owes one peer: a held sync request, and the saved counts it asked for. */
interface PeerProgress {
  /** The room's update sequence number once this peer's latest update message was applied. */
  lastSeq: number;
  /** Sync update messages received from this peer. */
  received: number;
  /** The last count sent in a `saved` message. */
  savedCount: number;
  /**
   * The peer's latest sync step 1, held until every update the peer sent before it (up to `seq`) is stored; at most
   * one per peer. `replaced` earlier requests it replaced each get an empty step 2, sent only when it is answered,
   * so no step 2 reaches the peer before what it confirms is stored.
   */
  held?: { stateVector: Uint8Array; seq: number; replaced: number };
  /** Counts to report, each once the saved sequence reaches its `seq`. Only for peers that want them. */
  counts: { seq: number; count: number }[];
}

export interface RoomOptions {
  /** How long updates are batched before one row is written. 0 writes on the next tick. */
  flushIntervalMs: number;
  /** Write a snapshot once this many update rows have piled up since the last one. */
  compactAfterUpdates: number;
  /** Largest encoded size a change may grow the document to. Changes that only delete are always taken. Unlimited when absent. */
  maxDocumentBytes?: number;
  /** Sync replies computed from the document, across every peer; past it peers get the cached full state. Unlimited when absent. */
  syncRequestRate?: Rate;
  /** Shortest time between two encodes of the whole document for sync replies; requests in between wait. Default 250 ms. */
  encodeIntervalMs?: number;
  /** Also write one once the last is this old and updates have come since, so restore points keep up with edits. */
  snapshotIntervalMs?: number;
  /** Most peers the room holds a sync request for while their edits are stored. Default 4096. */
  maxHeldReplies?: number;
}

/** The live, in-memory copy of one document, shared by every client connected to it. */
export class Room {
  /** Called once if the room stops because Yjs threw while applying an update; the owner drops the room (see `fail`). */
  onBroken: (() => void) | undefined;
  private isBroken = false;
  readonly documentId: string;
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  private readonly store: DocumentStore;
  private readonly options: RoomOptions;
  private readonly metrics: Metrics;
  /** Each peer and the awareness client ids it controls. */
  private readonly peers = new Map<Peer, Set<number>>();
  /** The actor each presence client id belongs to. Kept after the peer leaves, so no other actor can take the id over. */
  private readonly presenceActors = new Map<number, string>();
  /** Each actor's remembered presence ids, oldest first; an actor can only push out its own ids. */
  private readonly actorPresenceIds = new Map<string, Set<number>>();
  /** The connection currently sending each presence client id. */
  private readonly presencePeers = new Map<number, Peer>();
  /**
   * Updates not yet stored, each with the lowest sequence number it holds. An update that waits in the queue is
   * stored as it was sent, as a waiting row of its own (`waiting` is its place in the queue): merged with other
   * updates it would carry a gap.
   */
  private pendingUpdates: { update: Uint8Array; seq: number; waiting?: WaitingUpdate<Peer> }[] = [];
  /** Waiting rows whose update has since been applied or dropped, not yet settled in the store. */
  private readonly unsettledRows = { applied: new Set<string>(), dropped: new Set<string>() };
  /** Updates that build on state the document lacks, held as bytes outside the document until it has that state. */
  private readonly waiting: WaitQueue<Peer>;
  /** Sequence number of the latest update applied from a client; 0 before any. */
  private updateSeq = 0;
  /** Every update up to this sequence number is stored durably. */
  private savedSeq = 0;
  /** The lowest sequence number in each batch being written. */
  private readonly writing = new Set<number>();
  private readonly progress = new Map<Peer, PeerProgress>();
  /** Sync requests held across peers while their edits are stored, replaced ones included. */
  private heldReplies = 0;
  private isFlushRequested = false;
  private flushTimer: NodeJS.Timeout | undefined;
  /** Store writes for this document, run one at a time. */
  private storeQueue: Promise<void> = Promise.resolve();
  private updatesSinceSnapshot: number;
  private snapshotVersion: number | null;
  /** When the last snapshot was written, or the document loaded. */
  private snapshotAt = Date.now();
  private isClosed = false;
  private closing: Promise<void> | undefined;
  private closeDeadline = Number.POSITIVE_INFINITY;
  private compactFailures = 0;
  /** Epoch ms before which a failed compaction isn't retried on flush. */
  private compactRetryAt = 0;
  /** Whether the operator warning for stored data over the peer limits has been logged, so it is not repeated on every compaction. */
  private hasWarnedOverLimits = false;
  /** The document's encoded size: exact after a measure, then an upper bound grown by each applied update. */
  private documentBytes: number;
  private isDocumentBytesExact = true;
  /** When the document was last measured (performance.now()), so editors can't force a measure per message. */
  private documentBytesMeasuredAt = Number.NEGATIVE_INFINITY;
  /** When a measure was last taken just before a refusal; once a second per room, however many connections ask. */
  private refusalMeasuredAt = Number.NEGATIVE_INFINITY;
  /**
   * Updates applied since `recentFrom`, each with its sync update message, so clients just behind are answered
   * without an encode. Kept as two generations: when the newer one fills, the older is dropped, so a client just
   * covered stays covered. `logStart` is the position of `log[0]` among all updates the room has applied.
   */
  private log: RecentUpdate[] = [];
  private logStart = 0;
  /** Where the newer generation starts, and what it holds against `maxRecentUpdates`, `maxRecentBytes`, `maxRecentClients`. */
  private newerStart = 0;
  private newerBytes = 0;
  private newerClients = 0;
  /** The document's state vector at `logStart`, and at `newerStart`. */
  private recentFrom: Map<number, number>;
  private newerFrom: Map<number, number>;
  /**
   * The whole document as a framed sync step 2, and the log position it was encoded at. It stays valid while the log
   * still holds every update since, which are sent after it, so it is re-encoded only when the log rolls past it.
   */
  private fullState: { frame: Uint8Array; logIndex: number } | undefined;
  /** A framed sync step 2 with no structs and the whole delete set; kept until an update deletes something. */
  private inSyncFrame: Uint8Array | undefined;
  /** The room's budget of computed sync replies, across peers. */
  private readonly computedReplies: TokenBucket | undefined;
  /**
   * Sync requests waiting for the room's next encode, in arrival order: at most one per peer, its latest, kept as raw
   * bytes and decoded when served. A newer request from the same peer replaces the older one.
   */
  private readonly waiters = new Map<Peer, SyncWaiter>();
  private encodeTimer: NodeJS.Timeout | undefined;
  /** When the room last finished an encode of the whole document for a sync reply. */
  private encodedAt = Number.NEGATIVE_INFINITY;

  static async load(documentId: string, store: DocumentStore, options: RoomOptions, metrics: Metrics): Promise<Room> {
    const stored = await store.load(documentId);
    // A waiting row whose apply makes Yjs throw leaves the document it was applied to unusable, so the load starts over
    // from the stored rows without that row, which is then dropped and deleted. Each pass drops one more row at most.
    const thrown = new Set<string>();
    for (;;) {
      try {
        return Room.build(documentId, store, options, metrics, stored, thrown);
      } catch (error) {
        if (!(error instanceof WaitingRowThrew) || thrown.has(error.rowId)) throw error;
        thrown.add(error.rowId);
      }
    }
  }

  private static build(documentId: string, store: DocumentStore, options: RoomOptions, metrics: Metrics, stored: StoredDocument, thrown: ReadonlySet<string>): Room {
    const doc = new Y.Doc();
    try {
      return Room.replay(documentId, store, options, metrics, stored, thrown, doc);
    } catch (error) {
      doc.destroy();
      throw error;
    }
  }

  private static replay(documentId: string, store: DocumentStore, options: RoomOptions, metrics: Metrics, stored: StoredDocument, thrown: ReadonlySet<string>, doc: Y.Doc): Room {
    // Stored data that was applied to the document when it was written is loaded as it is: skipping it would hide
    // content from everyone, and an agent that reads the document would act on a partial one. Data that fails the
    // peer check (written before the limits, or by another server) is only reported, so an operator can repair it.
    // Waiting rows are different: nobody applied them, so each goes through the classifier again.
    const overLimits: string[] = [];
    const waiting = new WaitQueue<Peer>();
    const unsettled = { applied: [] as string[], dropped: [] as string[] };
    const check = { doc, maxBytes: Number.POSITIVE_INFINITY };
    if (stored.snapshot) {
      // Stored snapshots can be far bigger than one message, so no byte cap.
      if (classifyPeerUpdate(stored.snapshot, check) === "refuse") overLimits.push("snapshot");
      Y.applyUpdate(doc, stored.snapshot);
    }
    const refusedRows: { id: string; reason: string }[] = [];
    const dropRow = (rowId: string | undefined, reason: string): void => {
      if (rowId === undefined) return;
      unsettled.dropped.push(rowId);
      refusedRows.push({ id: rowId, reason });
    };
    // A waiting row is applied under the same two limits as a live update: the document's size limit, and Yjs throwing,
    // which abandons this pass (see `load`).
    const applyWaiting = (update: Uint8Array, rowId: string | undefined): "applied" | "too-large" => {
      const max = options.maxDocumentBytes;
      if (max !== undefined && Y.encodeStateAsUpdate(doc).byteLength + update.byteLength > max) return "too-large";
      try {
        Y.applyUpdate(doc, update);
      } catch {
        throw new WaitingRowThrew(rowId ?? "");
      }
      return "applied";
    };
    const drain = (advanced: Iterable<number>): void =>
      waiting.drain(
        doc,
        advanced,
        (entry) => {
          if (applyWaiting(entry.update, entry.rowId) === "too-large") {
            dropRow(entry.rowId, "too-large");
            return false;
          }
          if (entry.rowId !== undefined) unsettled.applied.push(entry.rowId);
          return true;
        },
        (entry) => {
          // Dropped after `apply` failed was reported above; the rest were refused when classified again.
          if (!refusedRows.some((row) => row.id === entry.rowId)) dropRow(entry.rowId, "refused");
        },
      );
    let isOverBound = false;
    const waitingRows = stored.waitingUpdates ?? [];
    let nextWaitingRow = 0;
    // Rows replay in the order they were written: a waiting row is classified against the document as it was then, so
    // an ordinary row stored after it, which may build on it, finds it applied.
    const replayWaitingRows = (appliedBefore: number): void => {
      for (; nextWaitingRow < waitingRows.length && waitingRows[nextWaitingRow]!.after <= appliedBefore; nextWaitingRow++) {
        const row = waitingRows[nextWaitingRow]!;
        if (thrown.has(row.id)) {
          dropRow(row.id, "failed");
          continue;
        }
        const assessment = assessPeerUpdate(row.update, check);
        if (assessment.verdict === "apply") {
          if (applyWaiting(row.update, row.id) === "too-large") dropRow(row.id, "too-large");
          else {
            unsettled.applied.push(row.id);
            drain(assessment.clients);
          }
        } else if (assessment.verdict === "wait" && assessment.needs.size > 0) {
          isOverBound ||= waiting.wouldOverflow(row.update.byteLength);
          waiting.add(row.update, undefined, assessment.needs, row.id);
        } else dropRow(row.id, "refused");
      }
    };
    stored.updates.forEach((update, index) => {
      replayWaitingRows(index);
      const assessment = assessPeerUpdate(update, check);
      if (assessment.verdict === "refuse") overLimits.push(`row ${index}`);
      Y.applyUpdate(doc, update);
      if (waiting.size > 0) drain(assessment.clients);
    });
    replayWaitingRows(Number.POSITIVE_INFINITY);
    const room = new Room(documentId, doc, store, options, metrics, stored, waiting, unsettled);
    if (overLimits.length > 0) room.warnOverLimits(overLimits);
    if (refusedRows.length > 0) {
      for (let i = 0; i < refusedRows.length; i++) countRejection(metrics, "refused-waiting-row");
      logEvent("warn", "stored-data.refused-waiting-row", { documentId, rows: refusedRows.slice(0, 20), rowCount: refusedRows.length });
    }
    if (isOverBound) {
      // Rows this server stored are kept, not dropped, even past the bounds a live connection is held to.
      logEvent("warn", "stored-data.wait-queue-over-limit", { documentId, waitingUpdates: waiting.size, waitingBytes: waiting.byteLength });
    }
    return room;
  }

  private constructor(
    documentId: string,
    doc: Y.Doc,
    store: DocumentStore,
    options: RoomOptions,
    metrics: Metrics,
    stored: StoredDocument,
    waiting: WaitQueue<Peer>,
    unsettled: { applied: string[]; dropped: string[] },
  ) {
    this.documentId = documentId;
    this.doc = doc;
    this.store = store;
    this.options = options;
    this.metrics = metrics;
    this.waiting = waiting;
    this.updatesSinceSnapshot = stored.updates.length + (stored.waitingUpdates?.length ?? 0);
    for (const id of unsettled.applied) this.unsettledRows.applied.add(id);
    for (const id of unsettled.dropped) this.unsettledRows.dropped.add(id);
    this.snapshotVersion = stored.snapshotVersion;
    this.documentBytes = options.maxDocumentBytes === undefined ? 0 : Y.encodeStateAsUpdate(doc).byteLength;
    this.recentFrom = Y.decodeStateVector(Y.encodeStateVector(doc));
    this.computedReplies = options.syncRequestRate && new TokenBucket(options.syncRequestRate);
    this.newerFrom = this.recentFrom;
    this.awareness = new awarenessProtocol.Awareness(doc);
    this.awareness.setLocalState(null);
    doc.on("update", (update: Uint8Array, origin: unknown) => this.onDocumentUpdate(update, origin));
    this.awareness.on("update", (change: AwarenessChange) => this.onAwarenessUpdate(change));
  }

  /** The tracked document size: an upper bound of the encoded size, used by the size limit. */
  get documentSizeBound(): number {
    return this.documentBytes;
  }

  get peerCount(): number {
    return this.peers.size;
  }

  /** Adds a peer and starts the sync handshake: our state vector, then everyone's presence. */
  join(peer: Peer): void {
    // A connection that waited for this room while it loaded can arrive after the room stopped: it retries, and reaches a fresh load.
    if (this.isBroken) return this.refuse(peer, "update-apply-failed", closeCode.outOfSync, "update failed");
    if (this.isClosed) throw new Error(`room ${this.documentId} is closed`);
    this.peers.set(peer, new Set());
    this.progress.set(peer, { lastSeq: 0, received: 0, savedCount: 0, counts: [] });
    const sync = encoding.createEncoder();
    encoding.writeVarUint(sync, messageType.sync);
    syncProtocol.writeSyncStep1(sync, this.doc);
    peer.send(encoding.toUint8Array(sync));
    const present = [...this.awareness.getStates().keys()];
    if (present.length > 0) peer.send(this.awarenessMessage(present));
  }

  /** Removes a peer and its presence. Safe to call twice. */
  leave(peer: Peer): void {
    const clientIds = this.peers.get(peer);
    if (!clientIds) return;
    this.peers.delete(peer);
    const held = this.progress.get(peer)?.held;
    if (held) this.heldReplies -= 1;
    this.progress.delete(peer);
    for (const id of clientIds) if (this.presencePeers.get(id) === peer) this.presencePeers.delete(id);
    if (clientIds.size > 0) awarenessProtocol.removeAwarenessStates(this.awareness, [...clientIds], null);
  }

  /** Handles one binary message from a peer. Refused messages close the peer's connection. */
  receive(peer: Peer, message: Uint8Array): void {
    if (this.isClosed || this.isBroken || !this.peers.has(peer)) return;
    try {
      const decoder = decoding.createDecoder(message);
      const type = decoding.readVarUint(decoder);
      if (type === messageType.sync) this.receiveSync(peer, decoder);
      else if (type === messageType.awareness) this.receiveAwareness(peer, decoding.readVarUint8Array(decoder));
      else if (type === messageType.queryAwareness) this.reply(peer, this.awarenessMessage([...this.awareness.getStates().keys()]));
      else this.refuse(peer, "unknown-message-type", closeCode.malformedMessage);
    } catch {
      this.refuse(peer, "malformed-message", closeCode.malformedMessage);
    }
  }

  /** Writes pending updates to the store, and a snapshot when enough have piled up. */
  async flush(): Promise<void> {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    // Waiting rows whose update has been applied are settled before anything is appended after them: a row written now may
    // build on that update, and a reader of the store must find the update applied by then, not still waiting.
    await this.settleWaitingRows();
    if (this.pendingUpdates.length === 0) return this.storeQueue;
    // A waiting update is written alone, as sent; the updates that were applied are merged into one row, up to the next one.
    const count = this.pendingUpdates[0]!.waiting !== undefined ? 1 : this.pendingUpdates.findIndex((pending, index) => index > 0 && pending.waiting !== undefined);
    const updates = this.pendingUpdates.splice(0, count === -1 ? this.pendingUpdates.length : count);
    const waiting = updates[0]!.waiting;
    const batch = updates.length === 1 ? updates[0]!.update : Y.mergeUpdates(updates.map((pending) => pending.update));
    const seq = Math.min(...updates.map((pending) => pending.seq));
    this.writing.add(seq);
    try {
      const rowId = await this.enqueue(() => this.store.appendUpdate(this.documentId, batch, waiting === undefined ? undefined : { isWaiting: true }));
      if (waiting !== undefined) {
        // The update may have been applied or dropped while its row was being written; the row is settled now.
        waiting.rowId = typeof rowId === "string" ? rowId : undefined;
        this.noteOutcome(waiting);
      }
    } catch (error) {
      // Keep the batch so the next flush retries it; clients still hold the edits too.
      this.writing.delete(seq);
      this.pendingUpdates.unshift({ update: batch, seq, ...(waiting === undefined ? {} : { waiting }) });
      this.metrics.persistFailures += 1;
      logEvent("error", "update.persist_failed", { documentId: this.documentId, error });
      if (!this.isClosed) this.scheduleFlush();
      throw error;
    }
    this.writing.delete(seq);
    this.metrics.updatesPersisted += 1;
    this.advanceSaved();
    this.updatesSinceSnapshot += 1;
    const isSnapshotDue =
      this.updatesSinceSnapshot >= this.options.compactAfterUpdates ||
      (this.options.snapshotIntervalMs !== undefined && Date.now() - this.snapshotAt >= this.options.snapshotIntervalMs);
    if (isSnapshotDue && Date.now() >= this.compactRetryAt) await this.compact();
    await this.settleWaitingRows();
    // What was queued behind a waiting update is written too.
    if (this.pendingUpdates.length > 0) await this.flush();
  }

  /**
   * Brings the document back to `state`'s content (a restore point) in one ordinary update: peers receive it like
   * any edit, and it is saved like one. Resolves once it is stored.
   */
  async restore(state: Uint8Array): Promise<void> {
    if (this.isBroken) throw new RoomStopped(this.documentId);
    if (this.isClosed) throw new Error(`room ${this.documentId} is closed`);
    const target = new Y.Doc();
    try {
      Y.applyUpdate(target, state);
      restoreContent(this.doc, target, restoreOrigin);
    } finally {
      target.destroy();
    }
    await this.flush();
  }

  /**
   * Flushes, writes a final snapshot if anything changed since the last one, and frees the document.
   * A failing flush is retried with backoff until it succeeds or `deadline` (epoch ms) passes, so edits are
   * not dropped on a short database outage. Calling again returns the same promise and can only move the deadline closer.
   */
  close(deadline = Number.POSITIVE_INFINITY): Promise<void> {
    this.closeDeadline = Math.min(this.closeDeadline, deadline);
    if (!this.closing) {
      this.isClosed = true;
      this.closing = this.finishClose();
    }
    return this.closing;
  }

  private async finishClose(): Promise<void> {
    try {
      await this.flushUntilSaved();
      if (this.updatesSinceSnapshot > 0 && !this.isBroken) await this.compact();
      await this.settleWaitingRows();
    } finally {
      clearTimeout(this.flushTimer);
      clearTimeout(this.encodeTimer);
      this.awareness.destroy();
      this.doc.destroy();
    }
  }

  private async flushUntilSaved(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      let failure: unknown = new Error("updates still pending after flush");
      try {
        await this.flush();
      } catch (error) {
        failure = error;
      }
      // A write already in flight may have failed and put its batch back, so check what is left, not just this call.
      if (this.pendingUpdates.length === 0) return;
      const remaining = this.closeDeadline - Date.now();
      if (remaining <= 0) {
        logEvent("error", "updates.lost", { documentId: this.documentId, pendingUpdates: this.pendingUpdates.length, error: failure });
        throw failure;
      }
      const backoff = Math.min(250 * 2 ** (attempt - 1), maxCloseRetryDelayMs);
      await new Promise((resolve) => setTimeout(resolve, Math.min(backoff, remaining)));
    }
  }

  private receiveSync(peer: Peer, decoder: decoding.Decoder): void {
    const syncType = decoding.readVarUint(decoder);
    const progress = this.progress.get(peer)!;
    if (syncType === syncProtocol.messageYjsSyncStep1) return this.receiveStepOne(peer, decoding.readVarUint8Array(decoder));
    if (syncType !== syncProtocol.messageYjsSyncStep2 && syncType !== syncProtocol.messageYjsUpdate) {
      this.refuse(peer, "unknown-sync-type", closeCode.malformedMessage);
      return;
    }
    const update = decoding.readVarUint8Array(decoder);
    const store = this.doc.store;
    // Yjs replaces these buffers when the kept-aside content changes and never edits them in place.
    const pendingStructsBefore = store.pendingStructs?.update ?? null;
    const pendingDeletesBefore = store.pendingDs;
    const waiting = this.applyFrom(peer, update);
    // A message that was refused or threw is not counted: only a message the room applied or holds can be confirmed.
    if (!this.peers.has(peer)) return;
    progress.received += 1;
    // An update that waits fires no update event, so nothing would store it. Queue the message itself, as sent, as a
    // waiting row: the room checks it again when it loads, and until it is stored this peer's confirmations wait like
    // for any other update.
    if (waiting !== undefined) this.queueForStorage(update, waiting);
    // Yjs keeps content aside only when the room loaded some from a stored snapshot (peer updates never leave any, see
    // `applyFrom`), and then fires no update event for a message that adds to it, so such a message is stored the same
    // way. A message that changes what is kept aside is such a message.
    else if (
      (store.pendingStructs !== null || store.pendingDs !== null) &&
      !(sameBytes(pendingStructsBefore, store.pendingStructs?.update ?? null) && sameBytes(pendingDeletesBefore, store.pendingDs))
    ) this.queueForStorage(update);
    progress.lastSeq = this.updateSeq;
    if (peer.wantsSavedCount) {
      const last = progress.counts.at(-1);
      // Messages that changed nothing new share an entry, which keeps the list as short as the unsaved updates.
      if (last && (last.seq === progress.lastSeq || progress.counts.length >= maxPendingCounts)) {
        last.seq = progress.lastSeq;
        last.count = progress.received;
      } else progress.counts.push({ seq: progress.lastSeq, count: progress.received });
      if (progress.lastSeq <= this.savedSeq) this.release(peer, progress);
      else this.requestFlush();
    }
  }

  /**
   * Applies a peer's update, holds it in the wait queue, or refuses it. A read-only peer's update is never applied or
   * checked: it earns 4403 when it would change the document. Otherwise the update is classified against the document as
   * it is now, and applied in this same synchronous step, so two updates can't pass against the same state and
   * leave pending structs together:
   * - `apply`: applied, and then the waiting updates that were missing what it added are classified again;
   * - `wait`: it builds on state the room lacks. It is kept as bytes in the queue, never given to Yjs, so Yjs holds no
   *   pending structs and nothing in the room's document depends on what Yjs would do with them. Past the queue's
   *   bounds, or the connection's share of them (a quarter), the connection is closed with 4510;
   * - `refuse`: unsafe on its own, and resending won't help, so the close is final (4400).
   * Returns the queue entry when the update was queued, so the caller stores it as sent, as a waiting row.
   */
  private applyFrom(peer: Peer, update: Uint8Array): WaitingUpdate<Peer> | undefined {
    if (!canEdit(peer.authorization.access)) {
      // A read-only client's sync step 2 repeats what we already have (its delete set always comes along);
      // refuse only an update that would change the document.
      if (wouldChange(this.doc, update)) this.refuse(peer, "read-only", closeCode.readOnly);
      return undefined;
    }
    // No byte cap on the check: the WebSocket's maxPayload already bounds a message.
    const assessment = assessPeerUpdate(update, { doc: this.doc, maxBytes: Number.POSITIVE_INFINITY });
    // A wait that names nothing to wait for could never be classified again, so it is as good as a refusal.
    if (assessment.verdict === "refuse" || (assessment.verdict === "wait" && assessment.needs.size === 0)) {
      this.refuse(peer, "unsafe-update", closeCode.malformedMessage);
      return undefined;
    }
    if (assessment.verdict === "wait") {
      const isRoomFull = this.waiting.wouldOverflow(update.byteLength);
      if (isRoomFull || this.waiting.wouldOverflowFor(peer, update.byteLength)) {
        logEvent("warn", "update.wait-queue-full", {
          documentId: this.documentId,
          actor: peer.authorization.actor,
          updateBytes: update.byteLength,
          waitingUpdates: this.waiting.size,
          waitingBytes: this.waiting.byteLength,
          limit: isRoomFull ? "room" : "connection",
        });
        this.refuse(peer, "wait-queue-full", closeCode.outOfSync, "too many updates waiting");
        return undefined;
      }
      return this.waiting.add(update, peer, assessment.needs);
    }
    if (this.applyChecked(update, peer, peer) === "applied") this.drainWaiting(assessment.clients);
    return undefined;
  }

  /**
   * Applies an update that classified as `apply`. When it can't be (past the size limit), closes `sender` if it is still
   * connected. When Yjs throws, the room stops (`fail`).
   */
  private applyChecked(update: Uint8Array, sender: Peer | undefined, origin: Peer | typeof fromWaitQueue): "applied" | "refused" | "threw" {
    if (this.isBroken) return "refused";
    const connected = sender !== undefined && this.peers.has(sender) ? sender : undefined;
    if (this.wouldExceedSizeLimit(update)) {
      countLimitHit(this.metrics, "document-size");
      if (connected) this.refuse(connected, "document-too-large", closeCode.documentTooLarge, "document too large");
      return "refused";
    }
    try {
      Y.applyUpdate(this.doc, update, origin);
      return "applied";
    } catch (error) {
      this.fail(error);
      return "threw";
    }
  }

  /**
   * Yjs threw while applying an update. It can throw after it integrated part of the update, or from inside its own
   * cleanup, which leaves the document unusable (it stops announcing updates), so the room stops instead of going on:
   * every peer is closed with 4510 and told to retry, nothing more is snapshotted, and the owner of the room drops it
   * (`onBroken`), so the next connection loads the document again from the store. The update was classified `apply`, so
   * if it was stored (as an applied row, or as a waiting row, which stays marked) the load replays it; if not, its
   * sender sends it again after reconnecting.
   */
  private fail(error: unknown): void {
    if (this.isBroken) return;
    this.isBroken = true;
    logEvent("error", "update.apply_failed", { documentId: this.documentId, error });
    for (const peer of [...this.peers.keys()]) this.refuse(peer, "update-apply-failed", closeCode.outOfSync, "update failed");
    this.onBroken?.();
  }

  /**
   * Classifies again the waiting updates that were missing state `advanced` clients have now reached (and, going on, the
   * clients their applies advance), and applies those that can be applied now. One that has become unsafe is dropped
   * and its sender, if still connected, is closed with 4400. An update that is applied or dropped has its row settled.
   */
  private drainWaiting(advanced: Iterable<number>): void {
    if (this.waiting.size === 0) return;
    this.waiting.drain(
      this.doc,
      advanced,
      (entry) => {
        const outcome = this.applyChecked(entry.update, entry.sender, fromWaitQueue);
        if (outcome === "applied") this.finish(entry, "applied");
        return outcome === "applied";
      },
      (entry) => {
        // The room stopped: this row stays as it is stored, and the next load classifies it again. The queue has marked
        // it dropped already; that mark is cleared so a write of the row still pending does not delete it afterwards.
        if (this.isBroken) {
          entry.outcome = undefined;
          return;
        }
        this.finish(entry, "dropped");
        if (entry.sender !== undefined && this.peers.has(entry.sender)) this.refuse(entry.sender, "unsafe-update", closeCode.malformedMessage);
      },
    );
  }

  /** Records how a waiting update ended, and has its row settled in the store. */
  private finish(entry: WaitingUpdate<Peer>, outcome: "applied" | "dropped"): void {
    entry.outcome = outcome;
    this.noteOutcome(entry);
  }

  /** Queues the row of a waiting update that has ended for settling, once its row is known. */
  private noteOutcome(entry: WaitingUpdate<Peer>): void {
    if (entry.rowId === undefined || entry.outcome === undefined) return;
    (entry.outcome === "applied" ? this.unsettledRows.applied : this.unsettledRows.dropped).add(entry.rowId);
    this.scheduleFlush();
  }

  /**
   * Tells the store which waiting rows have ended: an applied one becomes an ordinary row, a dropped one is deleted.
   * A failure keeps them for the next flush, snapshot or close; until then a reload checks them again, which gives the
   * same answers, except for an update dropped for the size limit or a failure, which a reload would apply.
   */
  private async settleWaitingRows(): Promise<void> {
    const { applied, dropped } = this.unsettledRows;
    if (applied.size === 0 && dropped.size === 0) return;
    const outcome = { applied: [...applied], dropped: [...dropped] };
    applied.clear();
    dropped.clear();
    try {
      await this.enqueue(() => this.store.settleWaitingUpdates(this.documentId, outcome));
    } catch (error) {
      for (const id of outcome.applied) applied.add(id);
      for (const id of outcome.dropped) dropped.add(id);
      this.metrics.persistFailures += 1;
      logEvent("error", "waiting-rows.settle_failed", { documentId: this.documentId, error });
    }
  }

  private receiveAwareness(peer: Peer, update: Uint8Array): void {
    // Each connection holds at most a few ids, so an honest message (even one echoing every entry the client
    // received) lists at most that many per connection in the room.
    const entries = awarenessEntries(update, maxPresenceIdsPerConnection * (this.peers.size + 1));
    const { actor } = peer.authorization;
    const owned = this.peers.get(peer)!;
    const kept: AwarenessEntry[] = [];
    const claimed: number[] = [];
    let skipped = 0;
    for (const entry of entries.values()) {
      const { id } = entry;
      if (owned.has(id)) {
        kept.push(entry);
        continue;
      }
      // Entries for ids this connection doesn't hold are skipped, not refused: y-websocket's provider echoes
      // every entry it receives. An id moves here only from a connection of the same actor, and only with a
      // newer clock than the room's (a reconnect whose old socket hasn't closed yet), never on an echo.
      const holder = this.presencePeers.get(id);
      const owner = holder?.authorization.actor ?? this.presenceActors.get(id);
      const isNewer = entry.clock > (this.awareness.meta.get(id)?.clock ?? 0);
      if ((owner !== undefined && owner !== actor) || (holder !== undefined && !isNewer) || entry.state === null) {
        skipped += 1;
        continue;
      }
      kept.push(entry);
      claimed.push(id);
    }
    if (skipped > 0) countRejection(this.metrics, "awareness-entries-skipped");
    if (owned.size + claimed.length > maxPresenceIdsPerConnection) {
      this.refuse(peer, "too-many-presence-ids", closeCode.malformedMessage);
      return;
    }
    for (const id of claimed) {
      const previous = this.presencePeers.get(id);
      if (previous && previous !== peer) this.peers.get(previous)?.delete(id);
      this.presencePeers.set(id, peer);
      this.rememberPresenceActor(id, actor);
      owned.add(id);
    }
    if (kept.length === 0) return;
    // Clients show the server's word for who this is, not what the client sent: at the top level and in
    // the `molat` field that @molat/sync's presence reads.
    const identity = { id: actor, kind: peer.authorization.kind ?? "user" };
    const stamped = encoding.createEncoder();
    encoding.writeVarUint(stamped, kept.length);
    for (const { id, clock, state } of kept) {
      encoding.writeVarUint(stamped, id);
      encoding.writeVarUint(stamped, clock);
      const { molat } = state ?? {};
      const withActor =
        state === null ? null : isRecord(molat) ? { ...state, actor: identity, molat: { ...molat, actor: identity } } : { ...state, actor: identity };
      encoding.writeVarString(stamped, JSON.stringify(withActor));
    }
    awarenessProtocol.applyAwarenessUpdate(this.awareness, encoding.toUint8Array(stamped), peer);
  }

  private rememberPresenceActor(id: number, actor: string): void {
    let ids = this.actorPresenceIds.get(actor);
    if (!ids) {
      ids = new Set();
      this.actorPresenceIds.set(actor, ids);
    }
    ids.delete(id);
    ids.add(id);
    this.presenceActors.set(id, actor);
    if (ids.size > maxRememberedPresenceIdsPerActor) {
      // Forget this actor's own oldest id; a live one stays protected through presencePeers.
      const oldest = ids.values().next().value!;
      ids.delete(oldest);
      this.presenceActors.delete(oldest);
    }
  }


  /**
   * True when `update` would take the document past its size limit. O(update) and no encode while the tracked
   * bound has room. Near the limit the room measures exactly, at most once a second, and estimates the update's real
   * growth: its new structs, plus a struct header for every item it splits. Deleting whole items costs nothing,
   * so users can always shrink a document. Before refusing (4413 says retrying won't help) it measures once more,
   * at most once a second per connection, so recent deletions can't cause a false refusal.
   */
  private wouldExceedSizeLimit(update: Uint8Array): boolean {
    const max = this.options.maxDocumentBytes;
    if (max === undefined) return false;
    const decoded = Y.decodeUpdate(update);
    if (this.documentBytes + growthBound(update, decoded) <= max) return false;
    const now = performance.now();
    if (!this.isDocumentBytesExact && now - this.documentBytesMeasuredAt >= minMeasureIntervalMs) {
      this.measureDocument(Y.encodeStateAsUpdate(this.doc), now);
    }
    const growth = estimatedGrowth(this.doc, update, decoded);
    if (this.documentBytes + growth <= max) return false;
    if (!this.isDocumentBytesExact && now - this.refusalMeasuredAt >= minMeasureIntervalMs) {
      this.refusalMeasuredAt = now;
      this.measureDocument(Y.encodeStateAsUpdate(this.doc), now);
      return this.documentBytes + growth > max;
    }
    return true;
  }

  private measureDocument(state: Uint8Array, now = performance.now()): void {
    this.metrics.documentMeasures += 1;
    this.tookFullState(state, now);
  }

  /** Keeps a full encode of the document, however it came about: as the size measure, and as the cached full reply. */
  private tookFullState(state: Uint8Array, now = performance.now()): void {
    if (this.options.maxDocumentBytes !== undefined) {
      this.documentBytes = state.byteLength;
      this.isDocumentBytesExact = true;
      this.documentBytesMeasuredAt = now;
    }
    this.fullState = { frame: syncMessage(syncProtocol.messageYjsSyncStep2, state), logIndex: this.logStart + this.log.length };
  }

  /**
   * Answers a sync step 1. Walking the whole document is O(document), so replies come from what the room keeps:
   * - a new client (empty state vector) gets the full state, then the updates since it was encoded;
   * - a client that has everything before the recent updates gets the delete set, then the recent updates it lacks;
   * - only an older client needs a reply computed for its state vector, within its actor's and the room's budget,
   *   and otherwise gets the full state too (correct, only larger).
   * When what a reply needs isn't kept, the request waits for the room's next encode: at most one per
   * `encodeIntervalMs`, and every waiting request is answered from it. A peer's replies keep their order.
   */
  private receiveStepOne(peer: Peer, stateVector: Uint8Array): void {
    // A client knows at most the document's clients plus a few of its own, so only that many entries are read; the
    // rest are treated as unknown and the reply is a little larger, never wrong. A client with many past sessions
    // sends such a vector on connect, before it has uploaded anything, so it is never closed for it.
    // A malformed vector throws here, before it reaches the encode timer, and the connection is refused as malformed.
    stateVector = limitStateVector(stateVector, this.doc.store.clients.size + stateVectorSlack);
    // Read here, before the request is held or replaces another, so a malformed vector is refused at once.
    const target = Y.decodeStateVector(stateVector);
    const progress = this.progress.get(peer);
    // A step 2 tells the client its edits are saved, so a request from a peer with updates still unsaved (or one
    // already held, which this one replaces) waits for the store, with everything it replaced; the whole reply is
    // sent then, logged updates first and the step 2 last. A peer with nothing unsaved (a new or read-only client) is answered at once.
    if (progress && (progress.held || progress.lastSeq > this.savedSeq)) return this.hold(peer, progress, stateVector);
    this.answerStepOne(peer, stateVector, this.waiters.get(peer), target);
  }

  /** Answers a request, or queues it for the next encode. `waiting` is the peer's queued earlier request, which this one replaces. */
  private answerStepOne(peer: Peer, stateVector: Uint8Array, waiting: SyncWaiter | undefined, target = Y.decodeStateVector(stateVector)): void {
    if (waiting) {
      // The client needs only the answer to its latest request; the one it replaces gets an empty reply, sent first.
      waiting.stateVector = stateVector.slice();
      waiting.replaced += 1;
      return;
    }
    const want = this.wantOf(target);
    if (this.isKept(want)) return void this.answer(peer, want, target);
    this.waiters.set(peer, { peer, stateVector: stateVector.slice(), replaced: 0 });
    this.scheduleEncode();
  }

  /** Holds the peer's latest request until its updates so far are stored; refuses a peer or room over its limit. */
  private hold(peer: Peer, progress: PeerProgress, stateVector: Uint8Array): void {
    // An earlier request still waiting for the encode is replaced like a held one: its empty reply must wait too.
    const waiting = this.waiters.get(peer);
    if (waiting) this.waiters.delete(peer);
    const replaced = (progress.held ? 1 + progress.held.replaced : 0) + (waiting ? 1 + waiting.replaced : 0);
    const maxHeld = this.options.maxHeldReplies ?? defaultMaxHeldReplies;
    // Only a request actually held counts against the room (one per peer); replaced ones are a counter, bounded per peer.
    if (replaced > maxReplacedRepliesPerPeer || (!progress.held && this.heldReplies + 1 > maxHeld)) {
      countLimitHit(this.metrics, "held-replies");
      this.refuse(peer, "rate-limited", closeCode.rateLimited, "too many requests waiting for storage");
      return;
    }
    if (!progress.held) this.heldReplies += 1;
    progress.held = { stateVector: stateVector.slice(), seq: progress.lastSeq, replaced };
    this.requestFlush();
  }

  /** What a reply to `target` needs, before budgets. */
  private wantOf(target: Map<number, number>): SyncWant {
    return target.size === 0 ? "full" : isAtLeast(target, this.recentFrom) ? "in-sync" : "computed";
  }

  /** A computed reply within the peer's actor's and the room's budgets; otherwise the full state (correct, only larger). */
  private withinBudget(peer: Peer, want: SyncWant): SyncWant {
    if (want !== "computed") return want;
    if ((peer.takeSyncComputation && !peer.takeSyncComputation()) || (this.computedReplies && !this.computedReplies.take(1))) {
      countLimitHit(this.metrics, "sync-requests");
      return "full";
    }
    return want;
  }

  /** How many sync requests wait for the room's next encode: at most one per peer. */
  get waitingRequests(): number {
    return this.waiters.size;
  }

  private isKept(want: SyncWant): boolean {
    return want === "full" ? this.fullState !== undefined : want === "in-sync" ? this.inSyncFrame !== undefined : false;
  }

  /**
   * Sends a kept reply: the logged updates the client may lack, then the frame, so the sync step 2 is the last message
   * of the reply and a client that treats it as "in sync" (y-websocket's `synced`, a request/response adapter) has
   * everything by then. Returns false if the peer was closed.
   */
  private answer(peer: Peer, want: SyncWant, target: Map<number, number>): boolean {
    if (want === "full") {
      const { frame, logIndex } = this.fullState!;
      for (const recent of this.log.slice(logIndex - this.logStart)) if (!this.reply(peer, recent.message)) return false;
      return this.reply(peer, frame);
    }
    // Whole updates, not a diff: a client ignores what it already has, and nothing is merged or copied per request.
    for (const recent of this.log) if (!isAtLeast(target, recent.ends) && !this.reply(peer, recent.message)) return false;
    return this.reply(peer, this.inSyncFrame!);
  }

  private scheduleEncode(): void {
    if (this.encodeTimer || this.isClosed) return;
    const delay = Math.max(0, this.encodedAt + (this.options.encodeIntervalMs ?? defaultEncodeIntervalMs) - performance.now());
    this.encodeTimer = setTimeout(() => {
      this.encodeTimer = undefined;
      this.serveWaiters();
    }, delay);
  }

  /** Does the one encode the waiting requests need, and answers them all from it, in order. */
  private serveWaiters(): void {
    const waiters = [...this.waiters.values()]
      .filter((waiter) => this.peers.has(waiter.peer))
      .map((waiter) => {
        const target = Y.decodeStateVector(waiter.stateVector);
        return { ...waiter, target, want: this.withinBudget(waiter.peer, this.wantOf(target)) };
      });
    this.waiters.clear();
    const needing = waiters.filter((waiter) => !this.isKept(waiter.want));
    let computed: { peer: Peer; frame: Uint8Array } | undefined;
    if (needing.length === 1 && needing[0]!.want === "computed") {
      const waiter = needing[0]!;
      computed = { peer: waiter.peer, frame: syncMessage(syncProtocol.messageYjsSyncStep2, this.encode(waiter.stateVector)) };
    } else if (needing.length > 0 && needing.every((waiter) => waiter.want === "in-sync")) {
      this.inSyncFrame = syncMessage(syncProtocol.messageYjsSyncStep2, this.encode(Y.encodeStateVector(this.doc)));
    } else if (needing.length > 0) {
      this.tookFullState(this.encode());
    }
    if (needing.length > 0) this.encodedAt = performance.now();
    for (const waiter of waiters) {
      let isOpen = true;
      for (let i = 0; i < waiter.replaced && isOpen; i++) isOpen = this.reply(waiter.peer, emptyStepTwo);
      if (!isOpen) continue;
      if (computed?.peer === waiter.peer) this.reply(waiter.peer, computed.frame);
      else this.answer(waiter.peer, this.isKept(waiter.want) ? waiter.want : "full", waiter.target);
    }
  }

  private encode(stateVector?: Uint8Array): Uint8Array {
    this.metrics.syncReplyEncodes += 1;
    return Y.encodeStateAsUpdate(this.doc, stateVector);
  }

  /** Sends the answer to a peer's request, charged to the peer: a small request can ask for a large reply. */
  private reply(peer: Peer, message: Uint8Array): boolean {
    if (!this.charge(peer, message.byteLength)) return false;
    peer.send(message);
    return true;
  }

  /** Charges work done for a peer's request to its byte allowance; closes the peer with 4429 when it runs out. */
  private charge(peer: Peer, bytes: number): boolean {
    if (!peer.takeReplyBytes || peer.takeReplyBytes(bytes)) return true;
    countLimitHit(this.metrics, "bytes");
    this.refuse(peer, "rate-limited", closeCode.rateLimited, "too many bytes");
    return false;
  }

  private onDocumentUpdate(update: Uint8Array, origin: unknown): void {
    const decoded = Y.decodeUpdate(update);
    // The up-to-date reply carries no structs, only the delete set, so an update that deletes nothing (typing) keeps it.
    if (decoded.ds.clients.size > 0) this.inSyncFrame = undefined;
    const ends = new Map<number, number>();
    for (const struct of decoded.structs) {
      if (struct instanceof Y.Skip) continue;
      const end = struct.id.clock + struct.length;
      if (end > (ends.get(struct.id.client) ?? 0)) ends.set(struct.id.client, end);
    }
    const message = this.syncUpdateMessage(update);
    this.log.push({ ends, message });
    this.newerBytes += update.byteLength;
    this.newerClients += ends.size;
    if (this.logStart + this.log.length - this.newerStart > maxRecentUpdates || this.newerBytes > maxRecentBytes || this.newerClients > maxRecentClients) {
      // Drop the older generation; clients behind what remains get a computed reply or the full state.
      this.log = this.log.slice(this.newerStart - this.logStart);
      this.logStart = this.newerStart;
      this.recentFrom = this.newerFrom;
      this.newerStart = this.logStart + this.log.length;
      this.newerBytes = 0;
      this.newerClients = 0;
      this.newerFrom = Y.decodeStateVector(Y.encodeStateVector(this.doc));
      if (this.fullState && this.fullState.logIndex < this.logStart) this.fullState = undefined;
    }
    if (this.options.maxDocumentBytes !== undefined) {
      this.documentBytes += growthBound(update, decoded);
      this.isDocumentBytesExact = false;
    }
    for (const peer of this.peers.keys()) if (peer !== origin) peer.send(message);
    // Edits taken in from a snapshot are already saved.
    if (origin === fromStore) return;
    this.metrics.updatesReceived += 1;
    this.metrics.updateBytesReceived += update.byteLength;
    // An update that waited was stored as sent when it was queued.
    if (origin === fromWaitQueue) return;
    this.queueForStorage(update);
  }

  /** Numbers an update and queues it for the next write; `waiting` for an update that waits, which is written as sent, alone, as a waiting row. */
  private queueForStorage(update: Uint8Array, waiting?: WaitingUpdate<Peer>): void {
    this.updateSeq += 1;
    this.pendingUpdates.push({ update, seq: this.updateSeq, ...(waiting === undefined ? {} : { waiting }) });
    this.scheduleFlush();
  }

  /** Writes pending updates on the next turn of the event loop, so peers waiting in the same turn share one write. */
  private requestFlush(): void {
    if (this.isFlushRequested || this.isClosed) return;
    this.isFlushRequested = true;
    setImmediate(() => {
      this.isFlushRequested = false;
      this.flush().catch(() => {});
    });
  }

  /** Moves the saved sequence number past every update stored, and sends what peers were waiting for. */
  private advanceSaved(): void {
    let lowestUnsaved = Number.POSITIVE_INFINITY;
    for (const pending of this.pendingUpdates) lowestUnsaved = Math.min(lowestUnsaved, pending.seq);
    for (const seq of this.writing) lowestUnsaved = Math.min(lowestUnsaved, seq);
    const saved = lowestUnsaved === Number.POSITIVE_INFINITY ? this.updateSeq : lowestUnsaved - 1;
    if (saved <= this.savedSeq) return;
    this.savedSeq = saved;
    for (const [peer, progress] of this.progress) this.release(peer, progress);
  }

  private release(peer: Peer, progress: PeerProgress): void {
    const held = progress.held;
    if (held && held.seq <= this.savedSeq) {
      progress.held = undefined;
      this.heldReplies -= 1;
      // Replies to the replaced requests come first, as they do for requests that never waited, then the latest one's.
      let isOpen = true;
      for (let i = 0; i < held.replaced && isOpen; i++) isOpen = this.reply(peer, emptyStepTwo);
      if (!isOpen) return;
      this.answerStepOne(peer, held.stateVector, undefined);
    }
    let count = progress.savedCount;
    while (progress.counts.length > 0 && progress.counts[0]!.seq <= this.savedSeq) count = progress.counts.shift()!.count;
    if (count === progress.savedCount) return;
    progress.savedCount = count;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageType.saved);
    encoding.writeVarUint(encoder, count);
    peer.send(encoding.toUint8Array(encoder));
  }

  private syncUpdateMessage(update: Uint8Array): Uint8Array {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageType.sync);
    syncProtocol.writeUpdate(encoder, update);
    return encoding.toUint8Array(encoder);
  }

  private onAwarenessUpdate({ added, updated, removed }: AwarenessChange): void {
    const changed = added.concat(updated, removed);
    if (changed.length === 0) return;
    const message = this.awarenessMessage(changed);
    for (const peer of this.peers.keys()) peer.send(message);
  }

  private awarenessMessage(clientIds: number[]): Uint8Array {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, messageType.awareness);
    encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, clientIds));
    return encoding.toUint8Array(encoder);
  }

  private refuse(peer: Peer, reason: string, code: number, message = reason): void {
    countRejection(this.metrics, reason);
    this.leave(peer);
    peer.close(code, message);
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.isClosed) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush().catch(() => {});
    }, this.options.flushIntervalMs);
  }

  /** Logs, once per room, that stored data fails the peer limits. It is loaded anyway; see `load`. */
  private warnOverLimits(sources: string[]): void {
    for (let i = 0; i < sources.length; i++) countRejection(this.metrics, "unsafe-stored-update");
    if (this.hasWarnedOverLimits) return;
    this.hasWarnedOverLimits = true;
    logEvent("warn", "stored-data.over-limits", {
      documentId: this.documentId,
      snapshotVersion: this.snapshotVersion,
      sources: sources.slice(0, 20),
      sourceCount: sources.length,
    });
  }

  private async compact(): Promise<void> {
    if (this.isBroken) return;
    try {
      await this.enqueue(async () => {
        // The room may have stopped while this task waited behind another store write.
        if (this.isBroken) return;
        // The snapshot is the room's own document, which holds only what was checked: updates that wait are not in
        // it, and the store leaves their rows alone.
        const state = Y.encodeStateAsUpdate(this.doc);
        // Compaction encodes the whole document anyway, so the size limit gets an exact measure for free.
        this.measureDocument(state);
        const snapshot = await this.store.compact(this.documentId, state, this.snapshotVersion);
        this.snapshotVersion = snapshot.version;
        this.updatesSinceSnapshot = 0;
        this.snapshotAt = Date.now();
        // The snapshot may hold edits another writer saved; take them in so the next snapshot keeps them too.
        // It is stored data, so it is taken in as it is; one that fails the peer check is only reported.
        if (classifyPeerUpdate(snapshot.state, { doc: this.doc, maxBytes: Number.POSITIVE_INFINITY }) === "refuse") {
          this.warnOverLimits(["compacted snapshot"]);
        }
        const before = this.waiting.size > 0 ? Y.decodeStateVector(Y.encodeStateVector(this.doc)) : undefined;
        Y.applyUpdate(this.doc, snapshot.state, fromStore);
        // What another writer saved may be what some waiting updates were missing.
        if (before !== undefined) {
          const advanced: number[] = [];
          for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(this.doc))) if (clock > (before.get(client) ?? 0)) advanced.push(client);
          this.drainWaiting(advanced);
        }
      });
      this.metrics.snapshotsWritten += 1;
      this.compactFailures = 0;
      this.compactRetryAt = 0;
    } catch (error) {
      // Back off so an object-storage outage doesn't re-read and re-merge every row on every flush.
      this.compactFailures += 1;
      this.compactRetryAt = Date.now() + Math.min(1_000 * 2 ** (this.compactFailures - 1), maxCompactRetryDelayMs);
      // Not fatal: the updates stay in Postgres and the next compaction covers them.
      this.metrics.persistFailures += 1;
      logEvent("error", "snapshot.write_failed", { documentId: this.documentId, error });
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.storeQueue.then(task);
    this.storeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}

interface AwarenessChange {
  added: number[];
  updated: number[];
  removed: number[];
}

/**
 * True when applying `update` would add content `doc` lacks or delete something `doc` hasn't deleted.
 * Linear in the update (plus a log factor) and in the structs its deletions cover; it never scans the whole document.
 */
function wouldChange(doc: Y.Doc, update: Uint8Array): boolean {
  const { structs, ds } = Y.decodeUpdate(update);
  if (addsContent(doc, structs)) return true;
  for (const [client, ranges] of ds.clients) {
    if (!isAlreadyDeleted(doc, client, ranges)) return true;
  }
  return false;
}

/** An update a room applied: the clock each client reaches in it, and its sync update message. */
interface RecentUpdate {
  readonly ends: Map<number, number>;
  readonly message: Uint8Array;
}

/** What a sync step 1 needs: the full state, the up-to-date reply plus recent updates, or a reply computed for it. */
type SyncWant = "full" | "in-sync" | "computed";

interface SyncWaiter {
  readonly peer: Peer;
  /** The latest request's state vector, undecoded. */
  stateVector: Uint8Array;
  /** Earlier requests it replaced; each gets an empty step 2, so a client counting replies gets one per request. */
  replaced: number;
}

/** A sync step 2 carrying an empty update: the answer to a request a newer one replaced. */
const emptyStepTwo = syncMessage(syncProtocol.messageYjsSyncStep2, new Uint8Array([0, 0]));

/** How many clients beyond the document's own a state vector is read for: the client itself, and a few it hasn't sent yet. */
const stateVectorSlack = 64;

/** A sync message of `syncType` (step 2 or update) carrying `update`, framed once. */
function syncMessage(syncType: number, update: Uint8Array): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, messageType.sync);
  encoding.writeVarUint(encoder, syncType);
  encoding.writeVarUint8Array(encoder, update);
  return encoding.toUint8Array(encoder);
}

/**
 * True when `stateVector` has every client at least at its clock in `floor`. O(size of `stateVector`), which the
 * peer that sent it paid for in message bytes: `floor` has no zero clocks, so a smaller `stateVector` can't cover it.
 */
function isAtLeast(stateVector: Map<number, number>, floor: Map<number, number>): boolean {
  if (stateVector.size < floor.size) return false;
  for (const [client, clock] of floor) if ((stateVector.get(client) ?? 0) < clock) return false;
  return true;
}

type DecodedUpdate = ReturnType<typeof Y.decodeUpdate>;

/**
 * An upper bound of how much applying `update` can grow any document: its own bytes, plus one struct header for each
 * item its structs or delete ranges can split (an insert splits at most one item, a delete range at most two). O(update).
 */
function growthBound(update: Uint8Array, { structs, ds }: DecodedUpdate): number {
  let splits = 0;
  for (const struct of structs) if (!(struct instanceof Y.Skip)) splits += 1;
  for (const ranges of ds.clients.values()) splits += 2 * ranges.length;
  return update.byteLength + maxStructBytes * splits;
}

/** About how much applying `update` grows `doc`: the structs `doc` lacks, and a header for every item it splits. */
function estimatedGrowth(doc: Y.Doc, update: Uint8Array, { structs, ds }: DecodedUpdate): number {
  let splits = 0;
  for (const [client, ranges] of ds.clients) splits += deletionSplits(doc, client, ranges);
  const newStructs = structs.filter(
    (struct) => !(struct instanceof Y.Skip) && struct.id.clock + struct.length > Y.getState(doc.store, struct.id.client),
  ).length;
  return (newStructs > 0 ? newStructBytes(doc, update, structs) : 0) + maxStructBytes * (newStructs + splits);
}

/** How many of `doc`'s live items the delete `ranges` cut in two: a range edge inside an item not yet deleted. O(ranges · log n). */
function deletionSplits(doc: Y.Doc, client: number, ranges: readonly { clock: number; len: number }[]): number {
  const held = doc.store.clients.get(client);
  if (!held) return 0;
  const known = Y.getState(doc.store, client);
  let splits = 0;
  for (const range of ranges) {
    if (range.len <= 0) continue;
    for (const edge of [range.clock, range.clock + range.len]) {
      if (edge <= 0 || edge >= known) continue;
      const item = held[Y.findIndexSS(held, edge)]!;
      if (item.id.clock < edge && !item.deleted) splits += 1;
    }
  }
  return splits;
}

/** The encoded size of the structs in `update` that `doc` lacks. O(update). */
function newStructBytes(doc: Y.Doc, update: Uint8Array, structs: readonly (Y.Item | Y.GC | Y.Skip)[]): number {
  // Both diffs carry the same delete set; the first also carries the structs `doc` lacks.
  const everything = encoding.createEncoder();
  const clients = new Set(structs.map((struct) => struct.id.client));
  encoding.writeVarUint(everything, clients.size);
  for (const client of clients) {
    encoding.writeVarUint(everything, client);
    encoding.writeVarUint(everything, Number.MAX_SAFE_INTEGER);
  }
  const withNewStructs = Y.diffUpdate(update, Y.encodeStateVector(doc)).byteLength;
  const deletesOnly = Y.diffUpdate(update, encoding.toUint8Array(everything)).byteLength;
  return Math.max(1, withNewStructs - deletesOnly);
}

/** True when any of `structs` is content `doc` doesn't hold yet. */
function addsContent(doc: Y.Doc, structs: readonly (Y.Item | Y.GC | Y.Skip)[]): boolean {
  // Each struct on its own: a client's structs may start above clock 0, which a state vector of the update hides.
  for (const struct of structs) {
    if (struct instanceof Y.Skip) continue;
    if (struct.id.clock + struct.length > Y.getState(doc.store, struct.id.client)) return true;
  }
  return false;
}

/** True when every clock in `ranges` names a struct `doc` holds and has deleted. */
function isAlreadyDeleted(doc: Y.Doc, client: number, ranges: readonly { clock: number; len: number }[]): boolean {
  const sorted = ranges.filter((range) => range.len > 0).sort((left, right) => left.clock - right.clock);
  if (sorted.length === 0) return true;
  const known = Y.getState(doc.store, client);
  const held = doc.store.clients.get(client);
  if (!held) return false;
  // Clocks below `checked` are known to be deleted, so overlapping ranges never walk the same structs twice.
  let checked = 0;
  for (const range of sorted) {
    const end = range.clock + range.len;
    if (end > known) return false;
    let clock = Math.max(range.clock, checked);
    if (clock >= end) continue;
    for (let index = Y.findIndexSS(held, clock); clock < end; index++) {
      const struct = held[index]!;
      if (!struct.deleted) return false;
      clock = struct.id.clock + struct.length;
    }
    checked = clock;
  }
  return true;
}

interface AwarenessEntry {
  id: number;
  clock: number;
  state: Record<string, unknown> | null;
}

/** The entries of an awareness update, the last one per id. Throws on malformed input, before anything is applied. */
function awarenessEntries(update: Uint8Array, maxEntries: number): Map<number, AwarenessEntry> {
  const decoder = decoding.createDecoder(update);
  const count = decoding.readVarUint(decoder);
  if (count > maxEntries) throw new Error("too many presence entries in one message");
  const entries = new Map<number, AwarenessEntry>();
  for (let i = 0; i < count; i++) {
    const id = decoding.readVarUint(decoder);
    const clock = decoding.readVarUint(decoder);
    // The state, parsed here so a bad entry refuses the whole message; it must be an object (or null to clear).
    const text = decoding.readVarString(decoder);
    if (!isNestingWithin(text, maxPresenceStateDepth)) throw new Error("presence state nested too deeply");
    const state: unknown = JSON.parse(text);
    if (state !== null && !isRecord(state)) throw new Error("presence state must be an object");
    entries.delete(id);
    entries.set(id, { id, clock, state });
  }
  if (decoding.hasContent(decoder)) throw new Error("trailing bytes in awareness update");
  return entries;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** True when the JSON text never nests objects or arrays deeper than `max`. One pass, linear in the text. */
function isNestingWithin(text: string, max: number): boolean {
  let depth = 0;
  let isInString = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isInString) {
      if (code === 0x5c) i += 1; // backslash: skip the escaped character
      else if (code === 0x22) isInString = false;
    } else if (code === 0x22) {
      isInString = true;
    } else if (code === 0x7b || code === 0x5b) {
      depth += 1;
      if (depth > max) return false;
    } else if (code === 0x7d || code === 0x5d) {
      depth -= 1;
    }
  }
  return true;
}

/**
 * The first `limit` entries of an encoded state vector, re-encoded; the work is bounded by `limit`, not by the
 * vector's length. Throws on a malformed vector. A vector within the limit is returned as it is.
 */
function limitStateVector(stateVector: Uint8Array, limit: number): Uint8Array {
  const decoder = decoding.createDecoder(stateVector);
  const count = decoding.readVarUint(decoder);
  if (count <= limit) return stateVector;
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, limit);
  for (let entry = 0; entry < limit; entry++) {
    encoding.writeVarUint(encoder, decoding.readVarUint(decoder));
    encoding.writeVarUint(encoder, decoding.readVarUint(decoder));
  }
  return encoding.toUint8Array(encoder);
}
