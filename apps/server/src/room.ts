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
export const messageType = { sync: 0, awareness: 1, queryAwareness: 3 } as const;

/** WebSocket close codes the server uses, besides the standard ones. */
export const closeCode = {
  malformedMessage: 4400,
  authorizationExpired: 4401,
  readOnly: 4403,
} as const;

/** Origin of edits a room takes in from its store, as opposed to from a peer. */
const fromStore = Symbol("from store");
/** How many presence client ids a room remembers the actor of. */
const maxRememberedPresenceIds = 10_000;
/** Longest wait between compaction attempts after failures. */
const maxCompactRetryDelayMs = 60_000;
/** Longest wait between retries of a closing room's flush. */
const maxCloseRetryDelayMs = 5_000;

/** One connected client, as a room sees it. The server adapts a WebSocket to this. */
export interface Peer {
  readonly authorization: Authorization;
  send(message: Uint8Array): void;
  close(code: number, reason: string): void;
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
      const reply = encoding.createEncoder();
      encoding.writeVarUint(reply, messageType.sync);
      syncProtocol.writeSyncStep2(reply, this.doc, decoding.readVarUint8Array(decoder));
      peer.send(encoding.toUint8Array(reply));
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
    Y.applyUpdate(this.doc, update, peer);
  }

  private receiveAwareness(peer: Peer, update: Uint8Array): void {
    const clientIds = awarenessClientIds(update);
    const { actor } = peer.authorization;
    for (const id of clientIds) {
      // A client id belongs to the first actor that sends it, for as long as the room is open.
      const owner = this.presenceActors.get(id);
      if (owner !== undefined && owner !== actor) {
        countRejection(this.metrics, "awareness-not-owned");
        return;
      }
    }
    const owned = this.peers.get(peer)!;
    for (const id of clientIds) {
      const previous = this.presencePeers.get(id);
      if (previous && previous !== peer) this.peers.get(previous)?.delete(id);
      this.presencePeers.set(id, peer);
      this.rememberPresenceActor(id, actor);
      owned.add(id);
    }
    // Clients show the server's word for who this is, not the name the client sent.
    const stamped = awarenessProtocol.modifyAwarenessUpdate(update, (state: Record<string, unknown> | null) =>
      state === null ? null : { ...state, actor: { id: actor } },
    );
    awarenessProtocol.applyAwarenessUpdate(this.awareness, stamped, peer);
  }

  private rememberPresenceActor(id: number, actor: string): void {
    if (!this.presenceActors.has(id) && this.presenceActors.size >= maxRememberedPresenceIds) {
      // Forget the oldest id nobody is using, so a long-lived room's memory stays bounded.
      for (const remembered of this.presenceActors.keys()) {
        if (!this.presencePeers.has(remembered)) {
          this.presenceActors.delete(remembered);
          break;
        }
      }
    }
    this.presenceActors.set(id, actor);
  }


  private onDocumentUpdate(update: Uint8Array, origin: unknown): void {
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

/** True when applying `update` would add content `doc` lacks or delete something `doc` hasn't deleted. */
function wouldChange(doc: Y.Doc, update: Uint8Array): boolean {
  const known = Y.decodeStateVector(Y.encodeStateVector(doc));
  const { structs, ds } = Y.decodeUpdate(update);
  // Each struct on its own: a client's structs may start above clock 0, which a state vector of the update hides.
  for (const struct of structs) {
    if (struct instanceof Y.Skip) continue;
    if (struct.id.clock + struct.length > (known.get(struct.id.client) ?? 0)) return true;
  }
  if (ds.clients.size === 0) return false;
  const deleted = Y.createDeleteSetFromStructStore(doc.store).clients;
  for (const [client, ranges] of ds.clients) {
    for (const range of ranges) {
      if (range.len > 0 && !isCovered(deleted.get(client) ?? [], range.clock, range.clock + range.len)) return true;
    }
  }
  return false;
}

/** True when [start, end) lies inside one of `ranges` (sorted and merged, as Yjs builds a delete set). */
function isCovered(ranges: readonly { clock: number; len: number }[], start: number, end: number): boolean {
  return ranges.some((range) => range.clock <= start && end <= range.clock + range.len);
}

/** The client ids an awareness update touches. Throws on malformed input, before anything is applied. */
function awarenessClientIds(update: Uint8Array): number[] {
  const decoder = decoding.createDecoder(update);
  const count = decoding.readVarUint(decoder);
  const ids: number[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(decoding.readVarUint(decoder));
    decoding.readVarUint(decoder); // clock
    // The state, parsed here so a bad entry refuses the whole message; it must be an object (or null to clear).
    const state: unknown = JSON.parse(decoding.readVarString(decoder));
    if (state !== null && (typeof state !== "object" || Array.isArray(state))) throw new Error("presence state must be an object");
  }
  if (decoding.hasContent(decoder)) throw new Error("trailing bytes in awareness update");
  return ids;
}
