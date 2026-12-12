import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { canEdit, type Authorization } from "./auth.ts";
import type { DocumentStore, StoredDocument } from "./document-store.ts";
import { logEvent } from "./log.ts";
import { countRejection, type Metrics } from "./metrics.ts";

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
} as const;

/** Origin of edits a room takes in from its store, as opposed to from a peer. */
const fromStore = Symbol("from store");
/** Presence client ids one connection may hold. y-protocols uses one per Y.Doc, so a few is plenty. */
const maxPresenceIdsPerConnection = 4;
/** Presence client ids a room remembers per actor after their connections leave. */
const maxRememberedPresenceIdsPerActor = 64;
/** Deepest nesting a presence state may have; deeper JSON is refused before it is parsed. */
const maxPresenceStateDepth = 32;
/** Longest wait between compaction attempts after failures. */
const maxCompactRetryDelayMs = 60_000;
/** Longest wait between retries of a closing room's flush. */
const maxCloseRetryDelayMs = 5_000;

/** One connected client, as a room sees it. The server adapts a WebSocket to this. */
export interface Peer {
  readonly authorization: Authorization;
  send(message: Uint8Array): void;
  close(code: number, reason: string): void;
  /** True when the client asked for `saved` messages. */
  readonly wantsSavedCount?: boolean;
}

/** What durability a room owes one peer: held sync replies, and the saved counts it asked for. */
interface PeerProgress {
  /** The room's update sequence number once this peer's latest update message was applied. */
  lastSeq: number;
  /** Sync update messages received from this peer. */
  received: number;
  /** The last count sent in a `saved` message. */
  savedCount: number;
  /** Sync step 2 replies to send, in order, once the room's saved sequence reaches each `seq`. */
  held: { seq: number; answer: () => void }[];
  /** Counts to report, each once the saved sequence reaches its `seq`. Only for peers that want them. */
  counts: { seq: number; count: number }[];
}

export interface RoomOptions {
  /** How long updates are batched before one row is written. 0 writes on the next tick. */
  flushIntervalMs: number;
  /** Write a snapshot once this many update rows have piled up since the last one. */
  compactAfterUpdates: number;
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
  /** The connection currently sending each presence client id. */
  private readonly presencePeers = new Map<number, Peer>();
  /** Updates not yet stored, each with the lowest sequence number it holds. */
  private pendingUpdates: { update: Uint8Array; seq: number }[] = [];
  /** Sequence number of the latest update applied from a client; 0 before any. */
  private updateSeq = 0;
  /** Every update up to this sequence number is stored durably. */
  private savedSeq = 0;
  /** The lowest sequence number in each batch being written. */
  private readonly writing = new Set<number>();
  private readonly progress = new Map<Peer, PeerProgress>();
  private isFlushRequested = false;
  private flushTimer: NodeJS.Timeout | undefined;
  /** Store writes for this document, run one at a time. */
  private storeQueue: Promise<void> = Promise.resolve();
  private updatesSinceSnapshot: number;
  private snapshotVersion: number | null;
  private isClosed = false;
  private closing: Promise<void> | undefined;
  private closeDeadline = Number.POSITIVE_INFINITY;
  private compactFailures = 0;
  /** Epoch ms before which a failed compaction isn't retried on flush. */
  private compactRetryAt = 0;

  static async load(documentId: string, store: DocumentStore, options: RoomOptions, metrics: Metrics): Promise<Room> {
    const stored = await store.load(documentId);
    const doc = new Y.Doc();
    if (stored.snapshot) Y.applyUpdate(doc, stored.snapshot);
    for (const update of stored.updates) Y.applyUpdate(doc, update);
    return new Room(documentId, doc, store, options, metrics, stored);
  }

  private constructor(
    documentId: string,
    doc: Y.Doc,
    store: DocumentStore,
    options: RoomOptions,
    metrics: Metrics,
    stored: StoredDocument,
  ) {
    this.documentId = documentId;
    this.doc = doc;
    this.store = store;
    this.options = options;
    this.metrics = metrics;
    this.updatesSinceSnapshot = stored.updates.length;
    this.snapshotVersion = stored.snapshotVersion;
    this.awareness = new awarenessProtocol.Awareness(doc);
    this.awareness.setLocalState(null);
    doc.on("update", (update: Uint8Array, origin: unknown) => this.onDocumentUpdate(update, origin));
    this.awareness.on("update", (change: AwarenessChange) => this.onAwarenessUpdate(change));
  }

  get peerCount(): number {
    return this.peers.size;
  }

  /** Adds a peer and starts the sync handshake: our state vector, then everyone's presence. */
  join(peer: Peer): void {
    if (this.isClosed) throw new Error(`room ${this.documentId} is closed`);
    this.peers.set(peer, new Set());
    this.progress.set(peer, { lastSeq: 0, received: 0, savedCount: 0, held: [], counts: [] });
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
      else if (type === messageType.queryAwareness) peer.send(this.awarenessMessage([...this.awareness.getStates().keys()]));
      else this.refuse(peer, "unknown-message-type", closeCode.malformedMessage);
    } catch {
      this.refuse(peer, "malformed-message", closeCode.malformedMessage);
    }
  }

  /** Writes pending updates to the store, and a snapshot when enough have piled up. */
  async flush(): Promise<void> {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.pendingUpdates.length === 0) return this.storeQueue;
    const updates = this.pendingUpdates;
    this.pendingUpdates = [];
    const batch = updates.length === 1 ? updates[0]!.update : Y.mergeUpdates(updates.map((pending) => pending.update));
    const seq = Math.min(...updates.map((pending) => pending.seq));
    this.writing.add(seq);
    try {
      await this.enqueue(() => this.store.appendUpdate(this.documentId, batch));
    } catch (error) {
      // Keep the batch so the next flush retries it; clients still hold the edits too.
      this.writing.delete(seq);
      this.pendingUpdates.unshift({ update: batch, seq });
      this.metrics.persistFailures += 1;
      logEvent("error", "update.persist_failed", { documentId: this.documentId, error });
      if (!this.isClosed) this.scheduleFlush();
      throw error;
    }
    this.writing.delete(seq);
    this.metrics.updatesPersisted += 1;
    this.advanceSaved();
    this.updatesSinceSnapshot += 1;
    if (this.updatesSinceSnapshot >= this.options.compactAfterUpdates && Date.now() >= this.compactRetryAt) await this.compact();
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
      if (this.updatesSinceSnapshot > 0) await this.compact();
    } finally {
      clearTimeout(this.flushTimer);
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
    if (syncType === syncProtocol.messageYjsSyncStep1) {
      const stateVector = decoding.readVarUint8Array(decoder);
      const answer = () => {
        const reply = encoding.createEncoder();
        encoding.writeVarUint(reply, messageType.sync);
        syncProtocol.writeSyncStep2(reply, this.doc, stateVector);
        peer.send(encoding.toUint8Array(reply));
      };
      // The step 2 reply is how clients learn their edits are saved, so it waits until the updates this peer sent
      // are stored. Replies stay in order; a client that sent nothing (a new one) is answered at once.
      if (progress.held.length === 0 && progress.lastSeq <= this.savedSeq) return answer();
      progress.held.push({ seq: progress.lastSeq, answer });
      this.requestFlush();
      return;
    }
    if (syncType !== syncProtocol.messageYjsSyncStep2 && syncType !== syncProtocol.messageYjsUpdate) {
      this.refuse(peer, "unknown-sync-type", closeCode.malformedMessage);
      return;
    }
    const update = decoding.readVarUint8Array(decoder);
    progress.received += 1;
    try {
      this.applyFrom(peer, update);
    } finally {
      progress.lastSeq = this.updateSeq;
      if (peer.wantsSavedCount) {
        const last = progress.counts.at(-1);
        // Messages that changed nothing new share an entry, which keeps the list as short as the unsaved updates.
        if (last && last.seq === progress.lastSeq) last.count = progress.received;
        else progress.counts.push({ seq: progress.lastSeq, count: progress.received });
        if (progress.lastSeq <= this.savedSeq) this.release(peer, progress);
        else this.requestFlush();
      }
    }
  }

  /** Applies a peer's update, or refuses it when the peer may only read and it would change the document. */
  private applyFrom(peer: Peer, update: Uint8Array): void {
    if (!canEdit(peer.authorization.access)) {
      // A read-only client's sync step 2 repeats what we already have (its delete set always comes along);
      // refuse only an update that would change the document.
      if (wouldChange(this.doc, update)) this.refuse(peer, "read-only", closeCode.readOnly);
      return;
    }
    Y.applyUpdate(this.doc, update, peer);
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


  private onDocumentUpdate(update: Uint8Array, origin: unknown): void {
    const message = this.syncUpdateMessage(update);
    for (const peer of this.peers.keys()) if (peer !== origin) peer.send(message);
    // Edits taken in from a snapshot are already saved.
    if (origin === fromStore) return;
    this.metrics.updatesReceived += 1;
    this.metrics.updateBytesReceived += update.byteLength;
    this.updateSeq += 1;
    this.pendingUpdates.push({ update, seq: this.updateSeq });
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
    while (progress.held.length > 0 && progress.held[0]!.seq <= this.savedSeq) progress.held.shift()!.answer();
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

  private refuse(peer: Peer, reason: string, code: number): void {
    countRejection(this.metrics, reason);
    this.leave(peer);
    peer.close(code, reason);
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.isClosed) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush().catch(() => {});
    }, this.options.flushIntervalMs);
  }

  private async compact(): Promise<void> {
    try {
      await this.enqueue(async () => {
        const snapshot = await this.store.compact(this.documentId, Y.encodeStateAsUpdate(this.doc), this.snapshotVersion);
        this.snapshotVersion = snapshot.version;
        this.updatesSinceSnapshot = 0;
        // The snapshot may hold edits another writer saved; take them in so the next snapshot keeps them too.
        Y.applyUpdate(this.doc, snapshot.state, fromStore);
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
  // Each struct on its own: a client's structs may start above clock 0, which a state vector of the update hides.
  for (const struct of structs) {
    if (struct instanceof Y.Skip) continue;
    if (struct.id.clock + struct.length > Y.getState(doc.store, struct.id.client)) return true;
  }
  for (const [client, ranges] of ds.clients) {
    if (!isAlreadyDeleted(doc, client, ranges)) return true;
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
