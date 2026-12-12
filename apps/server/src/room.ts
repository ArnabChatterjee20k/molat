import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { canEdit, type Authorization } from "./auth.ts";
import type { DocumentStore, StoredDocument } from "./document-store.ts";
import { TokenBucket, type Rate } from "./limits.ts";
import { logEvent } from "./log.ts";
import { countLimitHit, countRejection, type Metrics } from "./metrics.ts";

/** Message types on the wire: a varUint tag, then the y-protocols payload. */
export const messageType = { sync: 0, awareness: 1, queryAwareness: 3 } as const;

/** WebSocket close codes the server uses, besides the standard ones. */
export const closeCode = {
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
/** Clients named across one generation's updates, which every sync request scans. */
const maxRecentClients = 1024;
/** Shortest time between two measures of a document near its size limit. */
const minMeasureIntervalMs = 1000;
/** Longest wait between retries of a closing room's flush. */
const maxCloseRetryDelayMs = 5_000;

/** One connected client, as a room sees it. The server adapts a WebSocket to this. */
export interface Peer {
  readonly authorization: Authorization;
  send(message: Uint8Array): void;
  close(code: number, reason: string): void;
  /** Takes one sync reply that must be computed from the document. False answers with the full state. Unlimited when absent. */
  takeSyncComputation?(): boolean;
  /** Takes the bytes of a reply to this peer's request. False refuses it. Unlimited when absent. */
  takeReplyBytes?(bytes: number): boolean;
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
  private pendingUpdates: Uint8Array[] = [];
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
  /** The document's encoded size: exact after a measure, then an upper bound grown by each applied update. */
  private documentBytes: number;
  private isDocumentBytesExact = true;
  /** When the document was last measured (performance.now()), so editors can't force a measure per message. */
  private documentBytesMeasuredAt = Number.NEGATIVE_INFINITY;
  /** When each connection last had a measure taken before a refusal; one per second per connection. */
  private readonly refusalMeasuredAt = new WeakMap<Peer, number>();
  /** Sync replies that only change when the document does: to a new client, and to an up-to-date one. */
  private replyCache: { full?: Uint8Array; inSync?: Uint8Array } = {};
  /**
   * Updates applied since `recentFrom`, so clients just behind can be answered without an encode. Kept as two
   * generations: when the newer one fills, the older is dropped, so a client just covered stays covered.
   */
  private olderUpdates: RecentUpdate[] = [];
  private recentUpdates: RecentUpdate[] = [];
  /** What the newer generation holds, against `maxRecentUpdates`, `maxRecentBytes` and `maxRecentClients`. */
  private recentBytes = 0;
  private recentClients = 0;
  /** The document's state vector when `olderUpdates` started, and when `recentUpdates` started. */
  private recentFrom: Map<number, number>;
  /** The room's budget of computed sync replies, across peers. */
  private readonly computedReplies: TokenBucket | undefined;
  private newerFrom: Map<number, number>;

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
    if (this.isClosed) throw new Error(`room ${this.documentId} is closed`);
    this.peers.set(peer, new Set());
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
    const batch = updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates);
    try {
      await this.enqueue(() => this.store.appendUpdate(this.documentId, batch));
    } catch (error) {
      // Keep the batch so the next flush retries it; clients still hold the edits too.
      this.pendingUpdates.unshift(batch);
      this.metrics.persistFailures += 1;
      logEvent("error", "update.persist_failed", { documentId: this.documentId, error });
      if (!this.isClosed) this.scheduleFlush();
      throw error;
    }
    this.metrics.updatesPersisted += 1;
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
    if (syncType === syncProtocol.messageYjsSyncStep1) {
      const update = this.syncReply(peer, decoding.readVarUint8Array(decoder));
      if (!update) return;
      const reply = encoding.createEncoder();
      encoding.writeVarUint(reply, messageType.sync);
      encoding.writeVarUint(reply, syncProtocol.messageYjsSyncStep2);
      encoding.writeVarUint8Array(reply, update);
      this.reply(peer, encoding.toUint8Array(reply));
      return;
    }
    if (syncType !== syncProtocol.messageYjsSyncStep2 && syncType !== syncProtocol.messageYjsUpdate) {
      this.refuse(peer, "unknown-sync-type", closeCode.malformedMessage);
      return;
    }
    const update = decoding.readVarUint8Array(decoder);
    if (!canEdit(peer.authorization.access)) {
      // A read-only client's sync step 2 repeats what we already have (its delete set always comes along);
      // refuse only an update that would change the document.
      if (wouldChange(this.doc, update)) this.refuse(peer, "read-only", closeCode.readOnly);
      return;
    }
    if (this.wouldExceedSizeLimit(update, peer)) {
      countLimitHit(this.metrics, "document-size");
      this.refuse(peer, "document-too-large", closeCode.documentTooLarge, "document too large");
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


  /**
   * True when `update` would take the document past its size limit. O(update) and no encode while the tracked
   * bound has room. Near the limit the room measures exactly, at most once a second, and estimates the update's real
   * growth: its new structs, plus a struct header for every item it splits. Deleting whole items costs nothing,
   * so users can always shrink a document. Before refusing (4413 says retrying won't help) it measures once more,
   * at most once a second per connection, so recent deletions can't cause a false refusal.
   */
  private wouldExceedSizeLimit(update: Uint8Array, peer: Peer): boolean {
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
    if (!this.isDocumentBytesExact && now - (this.refusalMeasuredAt.get(peer) ?? Number.NEGATIVE_INFINITY) >= minMeasureIntervalMs) {
      this.refusalMeasuredAt.set(peer, now);
      this.measureDocument(Y.encodeStateAsUpdate(this.doc), now);
      return this.documentBytes + growth > max;
    }
    return true;
  }

  private measureDocument(state: Uint8Array, now = performance.now()): void {
    this.metrics.documentMeasures += 1;
    this.documentBytes = state.byteLength;
    this.isDocumentBytesExact = true;
    this.documentBytesMeasuredAt = now;
  }

  /**
   * The update that answers a sync step 1 carrying `stateVector`. Encoding the document is O(document), so: a new
   * client gets the cached full state; a client that is up to date, or behind only by recent updates, gets the cached
   * up-to-date reply plus those updates; only an older client needs an encode, which the peer pays for.
   */
  private syncReply(peer: Peer, stateVector: Uint8Array): Uint8Array | null {
    const target = Y.decodeStateVector(stateVector);
    if (target.size === 0) return (this.replyCache.full ??= this.encodeReply());
    if (isAtLeast(target, this.recentFrom)) {
      // A step 2 always carries the whole delete set; the recent updates this client lacks add its missing structs.
      const inSync = (this.replyCache.inSync ??= this.encodeReply(Y.encodeStateVector(this.doc)));
      const lacking = [...this.olderUpdates, ...this.recentUpdates].filter((recent) => !isAtLeast(target, recent.ends));
      if (lacking.length === 0) return inSync;
      // Diffing reads all of each lacking update, however little of it the client lacks.
      if (!this.charge(peer, lacking.reduce((sum, recent) => sum + recent.update.byteLength, 0))) return null;
      const missing = Y.diffUpdate(Y.mergeUpdates(lacking.map((recent) => recent.update)), stateVector);
      return Y.mergeUpdates([inSync, missing]);
    }
    // Past the peer's or the room's budget, the cached full state answers too: correct, only larger, and its bytes are
    // charged to the peer like any reply.
    if ((peer.takeSyncComputation && !peer.takeSyncComputation()) || (this.computedReplies && !this.computedReplies.take(1))) {
      countLimitHit(this.metrics, "sync-requests");
      return (this.replyCache.full ??= this.encodeReply());
    }
    return this.encodeReply(stateVector);
  }

  private encodeReply(stateVector?: Uint8Array): Uint8Array {
    this.metrics.syncReplyEncodes += 1;
    return Y.encodeStateAsUpdate(this.doc, stateVector);
  }

  /** Sends the answer to a peer's request, charged to the peer: a small request can ask for a large reply. */
  private reply(peer: Peer, message: Uint8Array): void {
    if (this.charge(peer, message.byteLength)) peer.send(message);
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
    this.replyCache = decoded.ds.clients.size === 0 ? { inSync: this.replyCache.inSync } : {};
    const ends = new Map<number, number>();
    for (const struct of decoded.structs) {
      if (struct instanceof Y.Skip) continue;
      const end = struct.id.clock + struct.length;
      if (end > (ends.get(struct.id.client) ?? 0)) ends.set(struct.id.client, end);
    }
    this.recentUpdates.push({ update, ends });
    this.recentBytes += update.byteLength;
    this.recentClients += ends.size;
    if (this.recentUpdates.length > maxRecentUpdates || this.recentBytes > maxRecentBytes || this.recentClients > maxRecentClients) {
      // Drop the older generation; clients behind what remains get a computed reply.
      this.olderUpdates = this.recentUpdates;
      this.recentFrom = this.newerFrom;
      this.recentUpdates = [];
      this.recentBytes = 0;
      this.recentClients = 0;
      this.newerFrom = Y.decodeStateVector(Y.encodeStateVector(this.doc));
    }
    if (this.options.maxDocumentBytes !== undefined) {
      this.documentBytes += growthBound(update, decoded);
      this.isDocumentBytesExact = false;
    }
    const message = this.syncUpdateMessage(update);
    for (const peer of this.peers.keys()) if (peer !== origin) peer.send(message);
    // Edits taken in from a snapshot are already saved.
    if (origin === fromStore) return;
    this.metrics.updatesReceived += 1;
    this.metrics.updateBytesReceived += update.byteLength;
    this.pendingUpdates.push(update);
    this.scheduleFlush();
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

  private async compact(): Promise<void> {
    try {
      await this.enqueue(async () => {
        const state = Y.encodeStateAsUpdate(this.doc);
        // Compaction encodes the whole document anyway, so the size limit gets an exact measure for free.
        this.measureDocument(state);
        const snapshot = await this.store.compact(this.documentId, state, this.snapshotVersion);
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
  if (addsContent(doc, structs)) return true;
  for (const [client, ranges] of ds.clients) {
    if (!isAlreadyDeleted(doc, client, ranges)) return true;
  }
  return false;
}

/** An update a room applied, with the clock each client reaches in it. */
interface RecentUpdate {
  readonly update: Uint8Array;
  readonly ends: Map<number, number>;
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
