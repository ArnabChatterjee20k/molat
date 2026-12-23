import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import type { Actor } from "@molat/engine";
import { canEdit, type Authorization } from "./auth.ts";
import { applicableTo, isConflicting } from "./conflicting-update.ts";
import type { DocumentStore, StoredDocument } from "./document-store.ts";
import { HeldUpdates, takeWaiting } from "./held-updates.ts";
import { TokenBucket, type Rate } from "./limits.ts";
import { conflictMessage, loadDocument, type LoadedDocument } from "./load-document.ts";
import { logEvent } from "./log.ts";
import { countLimitHit, countRejection, type Metrics } from "./metrics.ts";
import { restoreContent } from "./restore.ts";
import { isStorable } from "./storable-update.ts";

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
  /** The room can't go on: it starts again from what is stored, so reconnect and send again what isn't. */
  internalError: 1011,
  malformedMessage: 4400,
  authorizationExpired: 4401,
  readOnly: 4403,
  /** The change would grow the document past its size limit. Retrying it won't help. */
  documentTooLarge: 4413,
  /** Too many messages, bytes or connections: back off before reconnecting. */
  rateLimited: 4429,
} as const;

/** Origin of edits a room takes in from its store, as opposed to from a peer. */
const fromStore = Symbol("from store");
/** Origin of an update applied once what it waited for arrived: it goes to every peer. */
const fromHeld = Symbol("from held");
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
/** Most updates a room holds that wait for others. A client sends all it has in one when it connects again. */
const maxHeldUpdates = 256;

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

/** Thrown for work on a room that stopped because its document could not be kept in step with its store. */
export class RoomFailedError extends Error {
  constructor(documentId: string, cause?: unknown) {
    super(`room ${documentId} failed`, { cause });
    this.name = "RoomFailedError";
  }
}

/** The live, in-memory copy of one document, shared by every client connected to it. */
export class Room {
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
  /** The Yjs client id each actor's edits through `edit` are written under, by kind and id. Only the room writes under these. */
  private readonly writerIds = new Map<string, number>();
  private readonly ownIds = new Set<number>();
  /** The connection currently sending each presence client id. */
  private readonly presencePeers = new Map<number, Peer>();
  /** Updates not yet stored, each with the lowest sequence number it holds. */
  private pendingUpdates: PendingUpdate[] = [];
  /** Updates that wait for content the document doesn't have yet. */
  private readonly held: HeldUpdates;
  /** Stored rows the document does without. */
  private readonly setAsideRows: Uint8Array[];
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
  private hasFailed = false;
  /** False while a change is being applied, and for good once Yjs couldn't finish one: it reports no change after that. */
  private isSettled = true;
  /** The peer whose update is being applied. */
  private changeSender: Peer | undefined;
  /** Called when the room fails. Its owner closes it, and loads the document again for whoever comes next. */
  onFailed: (() => void) | undefined;
  private closing: Promise<void> | undefined;
  private closeDeadline = Number.POSITIVE_INFINITY;
  private compactFailures = 0;
  private isSkippingSnapshots = false;
  /** Epoch ms before which a failed compaction isn't retried on flush. */
  private compactRetryAt = 0;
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
    const loaded = loadDocument(stored);
    for (const { row, error } of loaded.setAside) {
      metrics.storedUpdatesSetAside += 1;
      logEvent("error", "stored-data.update_set_aside", { documentId, bytes: row.byteLength, error });
    }
    return new Room(documentId, loaded, store, options, metrics, stored);
  }

  private constructor(
    documentId: string,
    { doc, held, setAside, withoutRow }: LoadedDocument,
    store: DocumentStore,
    options: RoomOptions,
    metrics: Metrics,
    stored: StoredDocument,
  ) {
    this.documentId = documentId;
    this.doc = doc;
    this.held = held;
    this.setAsideRows = setAside.map(({ row }) => row);
    this.store = store;
    this.options = options;
    this.metrics = metrics;
    // Rows that stay in the store whatever happens are no reason to write a snapshot.
    this.updatesSinceSnapshot = Math.max(0, stored.updates.length - this.keptRows().length);
    this.snapshotVersion = stored.snapshotVersion;
    this.documentBytes = options.maxDocumentBytes === undefined ? 0 : Y.encodeStateAsUpdate(doc).byteLength + held.byteLength;
    this.recentFrom = Y.decodeStateVector(Y.encodeStateVector(doc));
    this.computedReplies = options.syncRequestRate && new TokenBucket(options.syncRequestRate);
    this.newerFrom = this.recentFrom;
    this.awareness = new awarenessProtocol.Awareness(doc);
    this.awareness.setLocalState(null);
    doc.on("beforeAllTransactions", () => (this.isSettled = false));
    doc.on("afterAllTransactions", () => (this.isSettled = true));
    doc.on("update", (update: Uint8Array, origin: unknown) => this.onDocumentUpdate(update, origin));
    this.awareness.on("update", (change: AwarenessChange) => this.onAwarenessUpdate(change));
    // The next snapshot of a store that leaves rows alone won't hold it, so it needs a row by then.
    if (withoutRow !== undefined && store.compactExcept) this.queueForStorage(withoutRow, true);
  }

  /** The stored rows a snapshot must neither hold nor replace. */
  private keptRows(): Uint8Array[] {
    return [...this.held.rows(), ...this.setAsideRows];
  }

  /** The tracked document size: an upper bound of the encoded size, used by the size limit. */
  get documentSizeBound(): number {
    return this.documentBytes;
  }

  get peerCount(): number {
    return this.peers.size;
  }

  /** True once the room stopped taking changes because one could not be stored or sent. */
  get isFailed(): boolean {
    return this.hasFailed;
  }

  /** Adds a peer and starts the sync handshake: our state vector, then everyone's presence. */
  join(peer: Peer): void {
    if (this.hasFailed) throw new RoomFailedError(this.documentId);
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
    if (this.isClosed || !this.peers.has(peer)) return;
    try {
      const decoder = decoding.createDecoder(message);
      const type = decoding.readVarUint(decoder);
      if (type === messageType.sync) this.receiveSync(peer, decoder);
      else if (type === messageType.awareness) this.receiveAwareness(peer, decoding.readVarUint8Array(decoder));
      else if (type === messageType.queryAwareness) this.reply(peer, this.awarenessMessage([...this.awareness.getStates().keys()]));
      else this.refuse(peer, "unknown-message-type", closeCode.malformedMessage);
    } catch {
      // A room that failed has already closed its peers.
      if (this.peers.has(peer)) this.refuse(peer, "malformed-message", closeCode.malformedMessage);
    }
  }

  /** Writes pending updates to the store, and a snapshot when enough have piled up. */
  async flush(): Promise<void> {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.pendingUpdates.length === 0) return this.storeQueue;
    const batches = batchesOf(this.pendingUpdates);
    this.pendingUpdates = [];
    for (const { seq } of batches) this.writing.add(seq);
    const writes = await Promise.allSettled(batches.map(({ update }) => this.enqueue(() => this.store.appendUpdate(this.documentId, update))));
    /** What goes back to be written again: clients still hold these edits too. */
    const unsaved = batches.filter((_, index) => writes[index]!.status === "rejected");
    for (const { seq } of batches) this.writing.delete(seq);
    this.pendingUpdates.unshift(...unsaved);
    this.metrics.updatesPersisted += batches.length - unsaved.length;
    this.updatesSinceSnapshot += batches.length - unsaved.length;
    this.advanceSaved();
    if (unsaved.length > 0) {
      const { reason: error } = writes.find((write) => write.status === "rejected") as PromiseRejectedResult;
      this.metrics.persistFailures += 1;
      logEvent("error", "update.persist_failed", { documentId: this.documentId, error });
      if (!this.isClosed) this.scheduleFlush();
      throw error;
    }
    const isSnapshotDue =
      this.updatesSinceSnapshot >= this.options.compactAfterUpdates ||
      (this.options.snapshotIntervalMs !== undefined && Date.now() - this.snapshotAt >= this.options.snapshotIntervalMs);
    if (isSnapshotDue && Date.now() >= this.compactRetryAt) await this.compact();
  }

  /**
   * Brings the document back to `state`'s content (a restore point) in one ordinary update: peers receive it like
   * any edit, and it is saved like one. Resolves once it is stored.
   */
  async restore(state: Uint8Array): Promise<void> {
    if (this.hasFailed) throw new RoomFailedError(this.documentId);
    if (this.isClosed) throw new Error(`room ${this.documentId} is closed`);
    const target = new Y.Doc();
    try {
      Y.applyUpdate(target, state);
      this.change(() => restoreContent(this.doc, target, restoreOrigin));
      this.applyReady();
    } finally {
      target.destroy();
    }
    const seq = this.updateSeq;
    await this.flush();
    // An earlier write may still be failing, and what the restore changed builds on it.
    if (this.savedSeq < seq) throw new Error(`the restore of ${this.documentId} is not stored yet`);
  }

  /**
   * Runs `change` on the document as an edit that comes from no peer, so every peer receives it, and saves it.
   * `isApplied` is false, with nothing run, when the document may not have room for about `growth` more bytes. `isSaved` is
   * false when the edit is in the room but not stored yet: it is kept and written later. Throws `RoomFailedError` when the
   * room fails on the edit.
   * `change` runs at once, with nothing awaited between the caller reading the document and writing it.
   * With `actor`, it is written under a Yjs client id of that actor's own, and the actor is present under that id for a
   * while, so connected editors can tell whose edit it is.
   */
  async edit(origin: unknown, growth: number, change: (doc: Y.Doc) => void, actor?: Actor): Promise<{ isApplied: boolean; isSaved: boolean }> {
    if (this.hasFailed) throw new RoomFailedError(this.documentId);
    if (this.isClosed) throw new Error(`room ${this.documentId} is closed`);
    const max = this.options.maxDocumentBytes;
    if (max !== undefined && this.documentBytes + growth > max) {
      if (!this.isDocumentBytesExact) this.measureDocument(this.encodeDocument());
      if (this.documentBytes + growth > max) {
        countLimitHit(this.metrics, "document-size");
        return { isApplied: false, isSaved: false };
      }
    }
    if (actor) this.changeAs(actor, change);
    else this.change(() => change(this.doc));
    this.applyReady();
    const seq = this.updateSeq;
    try {
      await this.flush();
    } catch {
      // The edit is in the room and kept for the next flush; the failure is already logged and counted.
    }
    // Not just this write: an earlier one still failing may hold what the edit builds on.
    return { isApplied: true, isSaved: this.savedSeq >= seq };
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
      if (this.updatesSinceSnapshot > 0 && !this.hasFailed) await this.compact();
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
    this.applyFrom(peer, update);
    // A message that was refused or threw is not counted: only a message the room applied can be confirmed.
    if (!this.peers.has(peer)) return;
    progress.received += 1;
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
   * Applies a peer's update, or refuses it when the peer may only read and it would change the document, or when it holds
   * something that could not be stored.
   */
  private applyFrom(peer: Peer, update: Uint8Array): void {
    if (!canEdit(peer.authorization.access)) {
      // A read-only client's sync step 2 repeats what we already have (its delete set always comes along);
      // refuse only an update that would change the document.
      if (wouldChange(this.doc, update)) this.refuse(peer, "read-only", closeCode.readOnly);
      return;
    }
    const decoded = Y.decodeUpdate(update);
    if (!isStorable(update, decoded)) {
      logEvent("warn", "update.unstorable", { documentId: this.documentId, actor: peer.authorization.actor });
      this.refuse(peer, "unstorable-update", closeCode.malformedMessage, "change can't be stored");
      return;
    }
    if (this.wouldExceedSizeLimit(update, decoded, peer)) {
      countLimitHit(this.metrics, "document-size");
      this.refuse(peer, "document-too-large", closeCode.documentTooLarge, "document too large");
      return;
    }
    if (isConflicting(this.doc, decoded.structs) || this.isWrittenAsRoom(decoded.structs)) {
      logEvent("warn", "update.conflicting", { documentId: this.documentId, actor: peer.authorization.actor });
      this.refuse(peer, "conflicting-update", closeCode.malformedMessage, "change conflicts with the document");
      return;
    }
    this.applyUpdate(applicableTo(this.doc, update, decoded.structs), peer, peer);
    this.applyReady();
  }

  /**
   * Applies an update. What the document can't take yet is held, and stored as a row of its own: no `update` event tells
   * of it, and until it is stored the sender's confirmations wait like for any other update. `row` is the stored row the
   * update came from, when it has one. An update that can't be applied stops the room, since Yjs may have stopped halfway.
   */
  private applyUpdate(update: Uint8Array, origin: unknown, sender?: Peer, row?: Uint8Array): void {
    try {
      this.change(() => Y.applyUpdate(this.doc, update, origin), sender);
    } catch (error) {
      throw this.fail(error, sender);
    }
    // Updates that failed on their turn count too: each costs a load one more replay.
    if (sender !== undefined && this.held.size + this.setAsideRows.length >= maxHeldUpdates && takeWaiting(this.doc) !== undefined) {
      // Not kept and not confirmed: the sender still has it, and nobody else is held up.
      countLimitHit(this.metrics, "held-updates");
      this.refuse(sender, "rate-limited", closeCode.rateLimited, "too many updates waiting for others");
      return;
    }
    const held = this.held.take(row);
    if (held === undefined || row !== undefined) return;
    if (this.options.maxDocumentBytes !== undefined) this.documentBytes += held.update.byteLength;
    this.queueForStorage(held.update, true);
  }

  /** Goes on without a stored row, which stays in the store. */
  private setAside(row: Uint8Array, error: unknown): void {
    this.setAsideRows.push(row);
    this.metrics.storedUpdatesSetAside += 1;
    logEvent("error", "stored-data.update_set_aside", { documentId: this.documentId, bytes: row.byteLength, error });
  }

  /** Applies held updates whose turn has come. One that fails is nobody's fault who is here, so everyone may come back. */
  private applyReady(): void {
    for (let ready = this.held.takeReady(); ready.length > 0; ready = this.held.takeReady()) {
      for (const { update, row } of ready) {
        const { structs } = Y.decodeUpdate(update);
        if (isConflicting(this.doc, structs)) this.setAside(row, new Error(conflictMessage));
        this.applyUpdate(applicableTo(this.doc, update, structs), fromHeld, undefined, row);
      }
    }
  }

  private changeAs(actor: Actor, change: (doc: Y.Doc) => void): void {
    const writerId = this.writerIdOf(actor);
    // Before the edit, so editors know the id when the update arrives.
    this.showWriter(writerId, actor);
    const roomId = this.doc.clientID;
    this.change(() => {
      this.doc.clientID = writerId;
      try {
        change(this.doc);
      } finally {
        this.doc.clientID = roomId;
      }
    });
  }

  private writerIdOf({ kind, id }: Actor): number {
    const key = `${kind}:${id}`;
    let writerId = this.writerIds.get(key);
    if (writerId === undefined) {
      do writerId = new Y.Doc().clientID;
      while (this.doc.store.clients.has(writerId) || this.awareness.meta.has(writerId) || this.ownIds.has(writerId));
      this.writerIds.set(key, writerId);
      this.ownIds.add(writerId);
    }
    return writerId;
  }

  /** Awareness drops the entry by itself about 30 s after the actor's last edit. */
  private showWriter(writerId: number, actor: Actor): void {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint(encoder, writerId);
    encoding.writeVarUint(encoder, (this.awareness.meta.get(writerId)?.clock ?? 0) + 1);
    // The same places a client's state has the actor; `state` is what the editor's presence channel reads.
    encoding.writeVarString(encoder, JSON.stringify({ actor, molat: { actor }, state: { clientId: writerId } }));
    awarenessProtocol.applyAwarenessUpdate(this.awareness, encoding.toUint8Array(encoder), this);
  }

  /** True when `structs` hold something new under an id only this room writes under. */
  private isWrittenAsRoom(structs: DecodedUpdate["structs"]): boolean {
    if (this.ownIds.size === 0) return false;
    return structs.some((struct) => !(struct instanceof Y.Skip) && this.ownIds.has(struct.id.client) && struct.id.clock + struct.length > Y.getState(this.doc.store, struct.id.client));
  }

  /** Runs `change` on the document, and stops the room when Yjs could not finish it or its result can't be stored. */
  private change(change: () => void, sender?: Peer): void {
    this.changeSender = sender;
    try {
      change();
    } catch (error) {
      if (this.isSettled) throw error;
      throw this.fail(error, sender);
    } finally {
      this.changeSender = undefined;
    }
    if (!this.isSettled) throw this.fail(new Error("a change was not finished"), sender);
    if (this.hasFailed) throw new RoomFailedError(this.documentId);
  }

  /**
   * Stops the room: every peer is closed and its owner is told, so the document is loaded again from its store. Updates
   * already waiting to be written still are. Peers hold what they sent and send it again when they reconnect; `sender`, whose
   * update the room could not take, is told not to.
   */
  private fail(error: unknown, sender?: Peer): RoomFailedError {
    if (!this.hasFailed) {
      this.hasFailed = true;
      this.metrics.roomsFailed += 1;
      logEvent("error", "room.failed", { documentId: this.documentId, ...(sender ? { actor: sender.authorization.actor } : {}), error });
      if (sender) this.refuse(sender, "failed-update", closeCode.malformedMessage, "change can't be stored");
      for (const peer of [...this.peers.keys()]) this.drop(peer);
      this.onFailed?.();
    }
    return new RoomFailedError(this.documentId, error);
  }

  /** Closes a peer that missed something, so it reconnects and gets it. */
  private drop(peer: Peer): void {
    this.leave(peer);
    peer.close(closeCode.internalError, "document reloading");
  }

  /** The whole document, or what `stateVector` lacks of it. A document that can't be encoded can't be stored or sent either. */
  private encodeDocument(stateVector?: Uint8Array): Uint8Array {
    try {
      return Y.encodeStateAsUpdate(this.doc, stateVector);
    } catch (error) {
      throw this.fail(error);
    }
  }

  private receiveAwareness(peer: Peer, update: Uint8Array): void {
    // Each connection holds at most a few ids, so an honest message (even one echoing every entry the client
    // received) lists at most that many per connection in the room.
    const entries = awarenessEntries(update, maxPresenceIdsPerConnection * (this.peers.size + 1) + this.ownIds.size);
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
      if (this.ownIds.has(id) || (owner !== undefined && owner !== actor) || (holder !== undefined && !isNewer) || entry.state === null) {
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
  private wouldExceedSizeLimit(update: Uint8Array, decoded: DecodedUpdate, peer: Peer): boolean {
    const max = this.options.maxDocumentBytes;
    if (max === undefined) return false;
    if (this.documentBytes + growthBound(update, decoded) <= max) return false;
    const now = performance.now();
    if (!this.isDocumentBytesExact && now - this.documentBytesMeasuredAt >= minMeasureIntervalMs) {
      this.measureDocument(this.encodeDocument(), now);
    }
    const growth = estimatedGrowth(this.doc, update, decoded);
    if (this.documentBytes + growth <= max) return false;
    if (!this.isDocumentBytesExact && now - this.refusalMeasuredAt >= minMeasureIntervalMs) {
      this.refusalMeasuredAt = now;
      this.measureDocument(this.encodeDocument(), now);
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
      this.documentBytes = state.byteLength + this.held.byteLength;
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
      try {
        this.serveWaiters();
      } catch (error) {
        this.fail(error);
      }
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
    return this.encodeDocument(stateVector);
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
    let decoded: DecodedUpdate;
    try {
      decoded = Y.decodeUpdate(update);
    } catch (error) {
      // Stored, it could never be loaded.
      this.fail(error, this.changeSender);
      return;
    }
    // Queued before anything else that could fail, so a change in the document is always stored. Edits taken in from a
    // snapshot already are.
    if (origin !== fromStore) {
      this.metrics.updatesReceived += 1;
      this.metrics.updateBytesReceived += update.byteLength;
      this.queueForStorage(update);
    }
    try {
      this.shareUpdate(update, decoded, origin);
    } catch (error) {
      this.fail(error);
    }
  }

  /** Sends an update to every peer but the one it came from, and remembers it for those who ask later. */
  private shareUpdate(update: Uint8Array, decoded: DecodedUpdate, origin: unknown): void {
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
    this.sendToPeers(message, origin);
  }

  /** Sends to every peer but `except`. One that can't be sent to is closed, and the others still get the message. */
  private sendToPeers(message: Uint8Array, except?: unknown): void {
    for (const peer of [...this.peers.keys()]) {
      if (peer === except || !this.peers.has(peer)) continue;
      try {
        peer.send(message);
      } catch (error) {
        logEvent("warn", "peer.send_failed", { documentId: this.documentId, error });
        this.drop(peer);
      }
    }
  }

  /** Numbers an update and queues it for the next write; with `isHeld`, in a row of its own. */
  private queueForStorage(update: Uint8Array, isHeld = false): void {
    this.updateSeq += 1;
    this.pendingUpdates.push({ update, seq: this.updateSeq, isHeld });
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
    this.sendToPeers(this.awarenessMessage(changed));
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

  /**
   * Whether a snapshot of everything stored would keep it all. An update that can't be used could make the whole snapshot
   * unreadable, and of two things under one id only one would be left. The document then keeps its rows.
   */
  private canMergeRows(): boolean {
    for (const row of this.held.takeConflicting()) this.setAside(row, new Error(conflictMessage));
    return this.setAsideRows.length === 0 && !this.held.isOverlapping();
  }

  /** Applies a snapshot, which may hold edits, and updates that wait, from another writer. */
  private takeInSnapshot(state: Uint8Array): void {
    try {
      this.change(() => Y.applyUpdate(this.doc, state, fromStore));
    } catch (error) {
      throw this.fail(error);
    }
    const held = this.held.takeFromSnapshot();
    if (held !== undefined && this.store.compactExcept) this.queueForStorage(held.update, true);
  }

  private async compact(): Promise<void> {
    if (!this.store.compactExcept && !this.canMergeRows()) {
      if (!this.isSkippingSnapshots) logEvent("warn", "snapshot.skipped", { documentId: this.documentId, setAside: this.setAsideRows.length });
      this.isSkippingSnapshots = true;
      return;
    }
    this.isSkippingSnapshots = false;
    try {
      await this.enqueue(async () => {
        // A snapshot of a document that is ahead of its updates would store what the room could not take.
        if (this.hasFailed) throw new RoomFailedError(this.documentId);
        const document = this.encodeDocument();
        const keptRows = this.keptRows();
        // Any store keeps what its snapshot is given, so there what waits goes along. A store merges its rows too.
        const waiting = this.store.compactExcept ? [] : this.held.updates();
        const state = waiting.length === 0 ? document : Y.mergeUpdates([document, ...waiting]);
        // Compaction encodes the whole document anyway, so the size limit gets an exact measure for free.
        this.measureDocument(document);
        const snapshot = await (this.store.compactExcept
          ? this.store.compactExcept(this.documentId, state, this.snapshotVersion, keptRows)
          : this.store.compact(this.documentId, state, this.snapshotVersion));
        this.snapshotVersion = snapshot.version;
        this.updatesSinceSnapshot = 0;
        this.snapshotAt = Date.now();
        // The snapshot may hold edits another writer saved; take them in so the next snapshot keeps them too.
        if (!this.hasFailed) {
          this.takeInSnapshot(snapshot.state);
          this.applyReady();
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

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.storeQueue.then(task);
    this.storeQueue = run.catch(() => {});
    return run;
  }
}

/** An update to store, and the lowest sequence number it holds. */
interface PendingUpdate {
  readonly update: Uint8Array;
  readonly seq: number;
  /** It waits for others, so it is never merged with them: its row stays until it is applied. */
  readonly isHeld: boolean;
}

/** What to write for `pending`: everything that fits in one row merged, each held update on its own. */
function batchesOf(pending: readonly PendingUpdate[]): PendingUpdate[] {
  const held = pending.filter((update) => update.isHeld);
  const others = pending.filter((update) => !update.isHeld);
  if (others.length < 2) return [...others, ...held];
  try {
    const update = Y.mergeUpdates(others.map((other) => other.update));
    Y.decodeUpdate(update);
    return [{ update, seq: others[0]!.seq, isHeld: false }, ...held];
  } catch (error) {
    logEvent("warn", "updates.merge_failed", { error });
    return [...pending];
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
