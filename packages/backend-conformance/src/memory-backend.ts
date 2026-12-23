// The reference backend: every contract in memory, keeping every rule. A model for adapters and a backend for tests.
import {
  BackendError,
  commentLimits,
  isAnchorId,
  maxPresenceStateBytes,
  presenceTiming,
  suggestionDetailsLimits,
  type Backend,
  type ChannelStatus,
  type Comment,
  type CommentAnchor,
  type CommentStore,
  type CommentThread,
  type DocumentStore,
  type Identity,
  type LoadedDocument,
  type PresenceChannel,
  type PresencePeer,
  type PresenceState,
  type AssetStore,
  type SuggestionDetails,
  type SuggestionDetailsInput,
  type SuggestionDetailsStore,
  type UpdateChannel,
  type UpdatesSince,
} from "@molat/backend";
import type { Actor, Doc } from "@molat/engine";
import { systemClock, type Clock } from "./clock.ts";
import { seededRandom } from "./support.ts";

/** What an actor may do with a document: `none` is signed in without access, `signed-out` has no valid credentials. */
export type Access = "edit" | "read" | "none" | "signed-out";

/** Imperfect live delivery, which the contract allows: random delays (so reordering) and duplicates. */
export interface LiveDelivery {
  readonly maxDelayMs: number;
  /** Chance, 0 to 1, that a live batch is delivered twice. */
  readonly duplicateRate: number;
  readonly seed?: number;
}

export interface MemoryBackendOptions {
  /** Default: the system clock. Pass a manual clock to move presence timing forward in tests. */
  clock?: Clock;
  /** What each actor may do with each document. Default: everyone edits. */
  accessFor?(actor: Actor, documentId: string): Access;
  /** Largest update `send` accepts. Default 1 MiB. */
  maxUpdateBytes?: number;
  /** Largest document `save` accepts, as JSON characters. Default 8 MiB. */
  maxDocumentBytes?: number;
  /** Whether the backend vouches for identities (it does when it is the one that checked them). Default true. */
  isIdentityVerified?: boolean;
  /** The name the backend's own records give an actor, shown for verified peers. Default: the actor id. */
  nameFor?(actor: Actor): string;
  /** Default: every live batch once, on the next tick. */
  liveDelivery?: LiveDelivery;
}

export interface MemoryBackend {
  /** The contracts, as `identity` sees them. */
  backend(identity: Identity): Backend;
  /**
   * Uploads, as `identity` sees them. Not part of `backend()`: the addresses it returns name no real host, so a page can't
   * load them; `readAsset` gives what is there.
   */
  assets(identity: Identity): AssetStore;
  /** The bytes uploaded to an address, or null when there is no file. */
  readAsset(url: string): Uint8Array | null;
  /**
   * Crashes and starts again: stored documents and updates stay, anything acknowledged but not yet written is lost,
   * connections drop and come back, presence resets.
   */
  restart(): Promise<void>;
  /** Backs up one document's updates. `restore` puts them back as a new incarnation, as the restore procedure says. */
  backup(documentId: string): Promise<{ restore(): Promise<void> }>;
  /** Ends a presence channel the way a crash would: no leave, no more re-publishing. */
  drop(channel: PresenceChannel): void;
}

/**
 * Ways to break one rule each. Only for proving the conformance kit catches every broken rule; never for use.
 * @internal
 */
export type Flaw =
  | "ack-before-store"
  | "lost-on-restart"
  | "cursor-skips"
  | "cursor-in-subscribe"
  | "cursor-without-incarnation"
  | "incarnation-ignored"
  | "restored-cursor-accepted"
  | "beyond-accepted"
  | "cursor-backwards"
  | "cursor-skips-rarely"
  | "send-not-atomic"
  | "compaction-overwrites-concurrent"
  | "offline-after-too-large"
  | "compact-unchecked"
  | "limit-unstated"
  | "limit-counts-total"
  | "restore-keeps-incarnation"
  | "compaction-drops-later"
  | "compaction-not-atomic"
  | "duplicate-refused"
  | "never-online"
  | "close-hangs"
  | "plain-errors"
  | "read-only-hidden"
  | "oversize-accepted"
  | "too-big-as-offline"
  | "no-access-as-unauthorized"
  | "signed-out-as-forbidden"
  | "echoes-self"
  | "publishes-out-of-order"
  | "actor-from-state"
  | "leave-ignored"
  | "never-stale"
  | "no-republish"
  | "oversize-relayed"
  | "oversize-silently-dropped"
  | "name-from-state"
  | "display-name-missing"
  | "size-in-characters"
  | "cap-too-low"
  | "reader-presence-refused"
  | "missing-as-empty"
  | "reader-save-stored"
  | "access-checked-on-create-only"
  | "save-creates-missing"
  | "create-reuses-id"
  | "create-not-stored"
  | "load-hides-read-only"
  | "create-overwrites"
  | "ignores-version"
  | "save-not-atomic"
  | "document-lost-on-restart"
  | "thread-missing-is-error"
  | "thread-ids-in-plain-object"
  | "thread-ids-repeat"
  | "thread-anchor-trimmed"
  | "thread-list-mixes-documents"
  | "thread-replies-newest-first"
  | "thread-body-cap-ignored"
  | "thread-quote-cap-ignored"
  | "thread-empty-body-accepted"
  | "thread-stored-before-checks"
  | "reply-to-missing-creates"
  | "resolve-missing-ignored"
  | "thread-reader-may-write"
  | "details-missing-is-error"
  | "details-ids-in-plain-object"
  | "details-put-merges"
  | "details-shared-across-documents"
  | "details-reason-cap-ignored"
  | "details-skill-cap-ignored"
  | "details-alternatives-count-ignored"
  | "details-alternative-cap-ignored"
  | "details-bad-id-accepted"
  | "details-stored-before-checks"
  | "details-reader-may-write"
  | "details-skill-dropped"
  | "asset-not-stored"
  | "asset-same-bytes-one-address"
  | "asset-remove-ignored"
  | "asset-remove-unchecked"
  | "asset-reader-may-write";

export function createMemoryBackend(options: MemoryBackendOptions = {}): MemoryBackend {
  return createFlawedMemoryBackend(options, undefined);
}

interface StoredUpdate {
  readonly seq: number;
  readonly bytes: Uint8Array;
}

/**
 * One document's updates. A cursor is `<incarnation>:<seq>` and covers every update with `seq` up to it. A new
 * incarnation (after a restore) makes every older cursor invalid.
 */
interface UpdateLog {
  readonly incarnation: string;
  entries: StoredUpdate[];
  /** The highest `seq` handed out. Every update up to it is in `entries` (or in a compaction at or below it). */
  counter: number;
  /** For the "lost-on-restart" flaw: updates acknowledged but not yet written. */
  unwritten: StoredUpdate[];
  /** For the "duplicate-refused" flaw. */
  seen: Set<string>;
  /** For the "limit-counts-total" flaw: bytes stored so far. */
  totalBytes: number;
  /** For the "cursor-skips-rarely" flaw: the highest `seq` a loadSince cursor has covered. */
  highestCovered: number;
  /** For the "restored-cursor-accepted" flaw: the incarnations this document had before its restores. */
  readonly formerIncarnations: readonly string[];
}

interface PresenceRoom {
  readonly peers: Map<string, PresencePeer>;
  readonly channels: Set<{ report(): void }>;
}

interface StoredThread {
  readonly id: string;
  readonly documentId: string;
  readonly anchor: CommentAnchor;
  readonly comments: Comment[];
  isResolved: boolean;
}

interface StoredDocument {
  readonly json: string;
  readonly version: string;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** @internal See `Flaw`. */
export function createFlawedMemoryBackend(options: MemoryBackendOptions, flaw: Flaw | undefined): MemoryBackend {
  const clock = options.clock ?? systemClock;
  const accessFor = options.accessFor ?? (() => "edit" as const);
  const maxUpdateBytes = options.maxUpdateBytes ?? 1024 * 1024;
  const maxDocumentBytes = options.maxDocumentBytes ?? 8 * 1024 * 1024;
  const isIdentityVerified = options.isIdentityVerified ?? true;
  const nameFor = options.nameFor ?? ((actor: Actor) => actor.id);
  const random = seededRandom(options.liveDelivery?.seed ?? 1);
  const logs = new Map<string, UpdateLog>();
  const updateChannels = new Map<string, Set<MemoryUpdateChannel>>();
  const rooms = new Map<string, PresenceRoom>();
  const documents = new Map<string, StoredDocument>();
  const threads = new Map<string, StoredThread>();
  /** What `CommentStore.subscribe` registered: each sends its listener the threads of its document, called after a change to one of them. */
  const threadSubscriptions = new Map<() => void, string>();
  const suggestionDetails = new Map<string, Map<string, SuggestionDetails>>();
  let threadCount = 0;
  let commentCount = 0;
  /** For the "document-lost-on-restart" flaw: saved but not yet written. */
  const unwrittenDocuments = new Map<string, StoredDocument>();
  let versionCount = 0;
  let incarnationCount = 0;
  let draftCount = 0;
  let peerCount = 0;
  let stopSweep: (() => void) | undefined;

  const has = (value: Flaw) => flaw === value;

  function logOf(documentId: string): UpdateLog {
    let log = logs.get(documentId);
    if (!log) {
      log = { incarnation: newIncarnation(), entries: [], counter: 0, unwritten: [], seen: new Set(), totalBytes: 0, highestCovered: 0, formerIncarnations: [] };
      logs.set(documentId, log);
    }
    return log;
  }

  function refusal(actor: Actor, documentId: string, needs: "read" | "edit"): BackendError | undefined {
    const access = accessFor(actor, documentId);
    if (access === "signed-out") return new BackendError(has("signed-out-as-forbidden") ? "forbidden" : "unauthorized", "no valid credentials");
    if (access === "none") return new BackendError(has("no-access-as-unauthorized") ? "unauthorized" : "forbidden", "no access to this document");
    if (needs === "edit" && access === "read") return new BackendError("forbidden", "read access only");
    return undefined;
  }

  function closedError(): Error {
    return has("plain-errors") ? new Error("channel closed") : new BackendError("offline", "channel closed");
  }

  function newIncarnation(): string {
    return `i${(++incarnationCount).toString(36)}${Math.floor(random() * 1e9).toString(36)}`;
  }

  function cursorFor(log: UpdateLog, seq: number): string {
    return has("cursor-without-incarnation") ? String(seq) : `${log.incarnation}:${seq}`;
  }

  /** The `seq` a cursor covers up to, after checking this backend issued it for this incarnation. */
  function parseCursor(log: UpdateLog, cursor: string | null): number {
    if (cursor === null) return 0;
    if (has("cursor-without-incarnation")) {
      if (!/^\d{1,15}$/.test(cursor)) throw new BackendError("invalid", "not a cursor from this backend");
      return Number(cursor);
    }
    const match = /^([a-z0-9]{1,40}):(\d{1,15})$/.exec(cursor);
    // "incarnation-ignored" checks only the position, so a cursor from another document or incarnation passes when its
    // seq is low enough; "restored-cursor-accepted" does the same for a cursor from before this document's restore.
    const isThisIncarnation =
      match?.[1] === log.incarnation || has("incarnation-ignored") || (has("restored-cursor-accepted") && log.formerIncarnations.includes(match?.[1] ?? ""));
    if (!match || !isThisIncarnation || (Number(match[2]) > log.counter && !has("beyond-accepted"))) {
      throw new BackendError("invalid", "not a cursor this backend issued for this document");
    }
    return Number(match[2]);
  }

  function store(documentId: string, log: UpdateLog, entry: StoredUpdate): void {
    if (has("lost-on-restart")) {
      log.unwritten.push(entry);
      setTimeout(() => {
        const index = log.unwritten.indexOf(entry);
        if (index >= 0) log.entries.push(...log.unwritten.splice(index, 1));
      }, 50);
    } else {
      log.entries.push(entry);
    }
    log.entries.sort((left, right) => left.seq - right.seq);
    relay(documentId, entry);
  }

  function relay(documentId: string, entry: StoredUpdate): void {
    for (const channel of updateChannels.get(documentId) ?? []) channel.deliver(entry);
  }

  function liveDelay(): number {
    const delivery = options.liveDelivery;
    return delivery ? Math.floor(random() * delivery.maxDelayMs) : 0;
  }

  class MemoryUpdateChannel implements UpdateChannel {
    status: ChannelStatus = { state: "connecting" };
    readonly limits = has("limit-unstated") ? undefined : { maxUpdateBytes };
    private readonly statusListeners = new Set<(status: ChannelStatus) => void>();
    private readonly subscribers = new Set<(updates: readonly Uint8Array[], cursor?: string) => void>();
    private readonly log = () => logOf(this.documentId);
    /** Updates this channel sent: the memory backend doesn't echo them back. */
    private readonly sent = new Set<StoredUpdate>();
    private isClosed = false;

    private readonly documentId: string;
    private readonly actor: Actor;

    constructor(documentId: string, actor: Actor) {
      this.documentId = documentId;
      this.actor = actor;
      let channels = updateChannels.get(documentId);
      if (!channels) updateChannels.set(documentId, (channels = new Set()));
      channels.add(this);
      this.connect();
    }

    connect(): void {
      if (has("never-online")) return;
      queueMicrotask(() => {
        if (this.isClosed) return;
        const access = accessFor(this.actor, this.documentId);
        if (access === "none" || access === "signed-out") this.setStatus({ state: "offline", error: refusal(this.actor, this.documentId, "read")! });
        else this.setStatus(access === "read" && !has("read-only-hidden") ? { state: "online", isReadOnly: true } : { state: "online" });
      });
    }

    /** A restart: the connection drops and comes back. */
    reconnect(): void {
      if (this.isClosed) return;
      this.setStatus({ state: "offline", error: new BackendError("unavailable", "backend restarting") });
      this.connect();
    }

    onStatus(listener: (status: ChannelStatus) => void): () => void {
      this.statusListeners.add(listener);
      return () => void this.statusListeners.delete(listener);
    }

    async send(update: Uint8Array): Promise<void> {
      if (this.isClosed) return this.afterClose();
      await tick();
      if (this.isClosed) return this.afterClose();
      const refused = refusal(this.actor, this.documentId, "edit");
      if (refused) throw refused;
      if (update.byteLength > maxUpdateBytes && has("too-big-as-offline")) {
        // As if a WebSocket close 1009 were reported as a dropped connection.
        const dropped = new BackendError("offline", "connection closed");
        this.setStatus({ state: "offline", error: dropped });
        this.connect();
        throw dropped;
      }
      if (update.byteLength > maxUpdateBytes && has("offline-after-too-large")) {
        setTimeout(() => {
          this.setStatus({ state: "offline", error: new BackendError("offline", "connection closed") });
          this.connect();
        }, 50);
      }
      if (update.byteLength > maxUpdateBytes && !has("oversize-accepted")) throw new BackendError("too-large", "update over the size limit");
      const log = logOf(this.documentId);
      if (has("limit-counts-total") && log.totalBytes + update.byteLength > maxUpdateBytes) throw new BackendError("too-large", "document over the size limit");
      log.totalBytes += update.byteLength;
      const bytes = update.slice();
      if (has("duplicate-refused")) {
        const key = bytes.join(",");
        if (log.seen.has(key)) throw new BackendError("invalid", "duplicate update");
        log.seen.add(key);
      }
      const entry = { seq: ++log.counter, bytes };
      this.sent.add(entry);
      if (has("cursor-skips")) {
        // Takes its number now and commits later, so numbers commit out of order.
        await sleep(entry.seq % 2 === 1 ? 10 : 0);
        store(this.documentId, log, entry);
      } else if (has("cursor-skips-rarely")) {
        // Like "cursor-skips", but only every 7th send, which commits once a loadSince cursor has moved past it.
        if (entry.seq % 7 === 0) {
          for (let waited = 0; log.highestCovered <= entry.seq && waited < 200; waited++) await sleep(1);
        }
        store(this.documentId, log, entry);
      } else if (has("send-not-atomic")) {
        // Reads the log, waits, and writes it back: a send landing in between is lost.
        const before = log.entries;
        await tick();
        log.entries = [...before, entry].sort((left, right) => left.seq - right.seq);
        relay(this.documentId, entry);
      } else if (has("ack-before-store")) {
        setTimeout(() => store(this.documentId, log, entry), 20);
      } else {
        store(this.documentId, log, entry);
      }
    }

    subscribe(listener: (updates: readonly Uint8Array[]) => void): () => void {
      this.subscribers.add(listener);
      return () => void this.subscribers.delete(listener);
    }

    deliver(entry: StoredUpdate): void {
      if (this.isClosed || this.sent.has(entry)) return;
      const copies = options.liveDelivery && random() < options.liveDelivery.duplicateRate ? 2 : 1;
      for (let i = 0; i < copies; i++) {
        setTimeout(() => {
          if (this.isClosed) return;
          // Live updates carry no cursor; the "cursor-in-subscribe" flaw adds one.
          const log = this.log();
          for (const listener of this.subscribers) {
            if (has("cursor-in-subscribe")) listener([entry.bytes], cursorFor(log, entry.seq));
            else listener([entry.bytes]);
          }
        }, liveDelay());
      }
    }

    async loadSince(cursor: string | null): Promise<UpdatesSince> {
      if (this.isClosed) return this.afterClose();
      await tick();
      if (this.isClosed) return this.afterClose();
      const refused = refusal(this.actor, this.documentId, "read");
      if (refused) throw refused;
      const log = logOf(this.documentId);
      const after = parseCursor(log, cursor);
      const stored = has("lost-on-restart") ? [...log.entries, ...log.unwritten].sort((left, right) => left.seq - right.seq) : log.entries;
      const updates = stored.filter((entry) => entry.seq > after).map((entry) => entry.bytes);
      const covered =
        has("cursor-skips") || has("cursor-skips-rarely")
          ? Math.max(after, ...stored.map((entry) => entry.seq))
          : has("cursor-backwards")
            ? Math.max(0, (after > 0 ? after : log.counter) - 1)
            : Math.max(after, log.counter);
      log.highestCovered = Math.max(log.highestCovered, covered);
      return { updates, cursor: cursorFor(log, covered) };
    }

    async compact(merged: Uint8Array, upTo: string): Promise<void> {
      if (this.isClosed) return this.afterClose();
      await tick();
      if (this.isClosed) return this.afterClose();
      const log = logOf(this.documentId);
      let seq: number;
      if (has("compact-unchecked")) {
        seq = Number(/(\d+)$/.exec(upTo)?.[1] ?? log.counter);
      } else {
        const refused = refusal(this.actor, this.documentId, "edit");
        if (refused) throw refused;
        seq = parseCursor(log, upTo);
      }
      const entry = { seq, bytes: merged.slice() };
      if (has("compaction-drops-later")) {
        log.entries = [entry];
      } else if (has("compaction-overwrites-concurrent")) {
        // Reads the log, waits, then writes back what it read: a send stored in between is dropped.
        const read = [...log.entries];
        await sleep(5);
        log.entries = [entry, ...read.filter((stored) => stored.seq > seq)];
      } else if (has("compaction-not-atomic")) {
        log.entries = log.entries.filter((stored) => stored.seq > seq);
        await sleep(5);
        log.entries.unshift(entry);
      } else {
        log.entries = [entry, ...log.entries.filter((stored) => stored.seq > seq)];
      }
    }

    close(): void {
      if (this.isClosed) return;
      this.isClosed = true;
      this.subscribers.clear();
      updateChannels.get(this.documentId)?.delete(this);
      this.setStatus({ state: "closed" });
    }

    private afterClose(): Promise<never> {
      return has("close-hangs") ? new Promise<never>(() => {}) : Promise.reject(closedError());
    }

    private setStatus(status: ChannelStatus): void {
      this.status = status;
      for (const listener of this.statusListeners) listener(status);
    }
  }

  function roomOf(documentId: string): PresenceRoom {
    let room = rooms.get(documentId);
    if (!room) rooms.set(documentId, (room = { peers: new Map(), channels: new Set() }));
    stopSweep ??= clock.every(1000, sweep);
    return room;
  }

  function sweep(): void {
    if (has("never-stale")) return;
    for (const room of rooms.values()) {
      let changed = false;
      for (const [peerId, peer] of room.peers) {
        if (clock.now() - peer.updatedAt > presenceTiming.staleAfterMs) {
          room.peers.delete(peerId);
          changed = true;
        }
      }
      if (changed) notify(room);
    }
  }

  function notify(room: PresenceRoom): void {
    for (const channel of room.channels) queueMicrotask(() => channel.report());
  }

  function presenceActor(own: Actor, state: PresenceState): Actor {
    const claimed = state.actor as { id?: unknown; kind?: unknown } | undefined;
    if (has("actor-from-state") && typeof claimed?.id === "string" && (claimed.kind === "user" || claimed.kind === "agent" || claimed.kind === "system")) {
      return { id: claimed.id, kind: claimed.kind };
    }
    return own;
  }

  class MemoryPresenceChannel implements PresenceChannel {
    readonly peerId = `peer-${++peerCount}`;
    private readonly listeners = new Set<(peers: readonly PresencePeer[]) => void>();
    private latest: PresenceState | null = null;
    private stopRepublish: (() => void) | undefined;
    private isClosed = false;

    private readonly documentId: string;
    private readonly actor: Actor;

    constructor(documentId: string, actor: Actor) {
      this.documentId = documentId;
      this.actor = actor;
      roomOf(documentId).channels.add(this);
      if (!has("no-republish")) this.stopRepublish = clock.every(presenceTiming.republishMs, () => this.republish());
    }

    async publish(state: PresenceState | null): Promise<void> {
      if (this.isClosed) throw new BackendError("offline", "channel closed");
      const refused = refusal(this.actor, this.documentId, has("reader-presence-refused") ? "edit" : "read");
      if (refused) throw refused;
      const json = state === null ? "" : JSON.stringify(state);
      const size = has("size-in-characters") ? json.length : new TextEncoder().encode(json).byteLength;
      const cap = has("cap-too-low") ? 1024 : maxPresenceStateBytes;
      if (state !== null && size > cap) {
        if (!has("oversize-relayed") && !has("oversize-silently-dropped")) throw new BackendError("too-large", "presence state over the cap");
        if (has("oversize-silently-dropped")) return;
      }
      this.latest = state;
      const arrive = () => this.arrive(state);
      if (has("publishes-out-of-order")) setTimeout(arrive, Math.floor(random() * 20));
      else arrive();
    }

    subscribe(listener: (peers: readonly PresencePeer[]) => void): () => void {
      this.listeners.add(listener);
      queueMicrotask(() => this.report());
      return () => void this.listeners.delete(listener);
    }

    close(): void {
      if (this.isClosed) return;
      if (!has("leave-ignored")) this.arrive(null);
      this.stop();
    }

    /** A crash: the peer stays in the room until it is stale. */
    stop(): void {
      this.isClosed = true;
      this.stopRepublish?.();
      this.listeners.clear();
      roomOf(this.documentId).channels.delete(this);
    }

    report(): void {
      const peers = [...roomOf(this.documentId).peers.values()].filter((peer) => has("echoes-self") || peer.peerId !== this.peerId);
      for (const listener of this.listeners) listener(peers);
    }

    private republish(): void {
      if (this.latest !== null) this.arrive(this.latest);
    }

    private arrive(state: PresenceState | null): void {
      if (this.isClosed) return;
      const room = roomOf(this.documentId);
      if (state === null) {
        if (has("leave-ignored")) return;
        room.peers.delete(this.peerId);
      } else {
        const actor = presenceActor(this.actor, state);
        const claimedName = typeof state.displayName === "string" ? state.displayName : undefined;
        const displayName = has("name-from-state") && claimedName ? claimedName : has("display-name-missing") ? undefined : nameFor(actor);
        room.peers.set(this.peerId, {
          peerId: this.peerId,
          actor,
          isVerified: isIdentityVerified,
          ...(displayName === undefined ? {} : { displayName }),
          state,
          updatedAt: clock.now(),
        });
      }
      notify(room);
    }
  }

  function documentStoreFor(actor: Actor): DocumentStore {
    const current = (documentId: string) => unwrittenDocuments.get(documentId) ?? documents.get(documentId);
    return {
      async load(documentId): Promise<LoadedDocument | null> {
        await tick();
        const stored = current(documentId);
        const refused = stored && has("access-checked-on-create-only") ? undefined : refusal(actor, documentId, "read");
        if (refused) throw refused;
        if (!stored) return has("missing-as-empty") ? { doc: { blocks: [] }, version: "" } : null;
        const isReadOnly = accessFor(actor, documentId) === "read" && !has("load-hides-read-only");
        return { doc: JSON.parse(stored.json) as Doc, version: stored.version, ...(isReadOnly ? { isReadOnly } : {}) };
      },
      async create(doc) {
        await tick();
        const documentId = has("create-reuses-id") ? "draft" : `draft-${++draftCount}`;
        const json = JSON.stringify(doc);
        if (json.length > maxDocumentBytes) throw new BackendError("too-large", "document over the size limit");
        const version = `v${++versionCount}`;
        if (!has("create-not-stored")) documents.set(documentId, { json, version });
        return { documentId, version };
      },
      async save(documentId, doc, baseVersion) {
        await tick();
        const refused = current(documentId) && has("access-checked-on-create-only") ? undefined : refusal(actor, documentId, "edit");
        if (refused && has("reader-save-stored") && accessFor(actor, documentId) === "read") {
          documents.set(documentId, { json: JSON.stringify(doc), version: `v${++versionCount}` });
        }
        if (refused) throw refused;
        const json = JSON.stringify(doc);
        if (json.length > maxDocumentBytes) throw new BackendError("too-large", "document over the size limit");
        const stored = current(documentId);
        const isCurrent =
          baseVersion === null
            ? stored === undefined || has("create-overwrites")
            : stored === undefined
              ? has("save-creates-missing")
              : stored.version === baseVersion;
        if (!isCurrent && !has("ignores-version")) throw new BackendError("conflict", "the document changed since that version");
        if (has("save-not-atomic")) await tick();
        const version = `v${++versionCount}`;
        if (has("document-lost-on-restart")) unwrittenDocuments.set(documentId, { json, version });
        else documents.set(documentId, { json, version });
        return { version };
      },
    };
  }

  /** The unknown thread's "document": enough to check credentials, which come before anything else. */
  const noDocument = "";

  function snapshot(thread: StoredThread): CommentThread {
    return structuredClone(thread);
  }

  function threadsOf(documentId: string): CommentThread[] {
    return [...threads.values()].filter((thread) => thread.documentId === documentId || has("thread-list-mixes-documents")).map(snapshot);
  }

  function threadsChanged(documentId: string): void {
    for (const [report, subscribed] of [...threadSubscriptions]) if (subscribed === documentId) report();
  }

  function checkLength(value: string, max: number, what: string): void {
    if (value.length > max) throw new BackendError("too-large", `${what} over ${max} characters`);
  }

  function commentStoreFor(actor: Actor): CommentStore {
    const mayWrite = (documentId: string) => (has("thread-reader-may-write") && accessFor(actor, documentId) === "read" ? undefined : refusal(actor, documentId, "edit"));
    const find = (threadId: string): StoredThread | undefined => (has("thread-ids-in-plain-object") ? (Object.fromEntries(threads) as Record<string, StoredThread | undefined>)[threadId] : threads.get(threadId));
    const checkBody = (body: string) => {
      if (body === "" && !has("thread-empty-body-accepted")) throw new BackendError("invalid", "a comment needs a body");
      if (!has("thread-body-cap-ignored")) checkLength(body, commentLimits.maxBodyChars, "body");
    };
    const newComment = (body: string): Comment => ({ id: `comment-${++commentCount}`, author: actor, body, createdAt: clock.now() });
    return {
      async list(documentId) {
        await tick();
        const refused = refusal(actor, documentId, "read");
        if (refused) throw refused;
        return threadsOf(documentId);
      },
      async get(threadId) {
        await tick();
        const thread = find(threadId);
        const refused = refusal(actor, thread?.documentId ?? noDocument, "read");
        if (refused) throw refused;
        if (thread === undefined && has("thread-missing-is-error")) throw new BackendError("not-found", "no such thread");
        // With the plain-object flaw, what the lookup found is returned as it is: it may not be a thread at all.
        return thread === undefined ? null : has("thread-ids-in-plain-object") ? thread : snapshot(thread);
      },
      async create(documentId, anchor, body) {
        await tick();
        const refused = mayWrite(documentId);
        if (refused) throw refused;
        const id = has("thread-ids-repeat") ? "thread-1" : `thread-${++threadCount}`;
        const stored: StoredThread = {
          id,
          documentId,
          anchor: { quote: has("thread-anchor-trimmed") ? anchor.quote.trim() : anchor.quote, blockId: anchor.blockId },
          comments: [],
          isResolved: false,
        };
        if (has("thread-stored-before-checks")) threads.set(id, stored);
        if (!has("thread-quote-cap-ignored")) checkLength(anchor.quote, commentLimits.maxQuoteChars, "quote");
        checkBody(body);
        stored.comments.push(newComment(body));
        threads.set(id, stored);
        threadsChanged(documentId);
        return snapshot(stored);
      },
      async reply(threadId, body) {
        await tick();
        let thread = find(threadId);
        const refused = mayWrite(thread?.documentId ?? noDocument);
        if (refused) throw refused;
        if (thread === undefined && has("reply-to-missing-creates")) {
          thread = { id: threadId, documentId: noDocument, anchor: { quote: "", blockId: "" }, comments: [], isResolved: false };
          threads.set(threadId, thread);
        }
        if (thread === undefined) throw new BackendError("not-found", "no such thread");
        checkBody(body);
        const comment = newComment(body);
        if (has("thread-replies-newest-first")) thread.comments.unshift(comment);
        else thread.comments.push(comment);
        threadsChanged(thread.documentId);
        return structuredClone(comment);
      },
      async resolve(threadId, isResolved) {
        await tick();
        const thread = find(threadId);
        const refused = mayWrite(thread?.documentId ?? noDocument);
        if (refused) throw refused;
        if (thread === undefined) {
          if (has("resolve-missing-ignored")) return;
          throw new BackendError("not-found", "no such thread");
        }
        thread.isResolved = isResolved;
        threadsChanged(thread.documentId);
      },
      subscribe(documentId, listener) {
        // Checked each time: someone who can't read the document hears nothing.
        const report = () => {
          if (!refusal(actor, documentId, "read")) listener(threadsOf(documentId));
        };
        threadSubscriptions.set(report, documentId);
        return () => void threadSubscriptions.delete(report);
      },
    };
  }

  function suggestionDetailsStoreFor(actor: Actor): SuggestionDetailsStore {
    const limits = suggestionDetailsLimits;
    const mayWrite = (documentId: string) => (has("details-reader-may-write") && accessFor(actor, documentId) === "read" ? undefined : refusal(actor, documentId, "edit"));
    /** One map of details per document, or (with the flaw) one for every document. */
    const detailsOf = (documentId: string): Map<string, SuggestionDetails> => {
      const key = has("details-shared-across-documents") ? "" : documentId;
      let details = suggestionDetails.get(key);
      if (!details) suggestionDetails.set(key, (details = new Map()));
      return details;
    };
    function check(suggestionId: string, input: SuggestionDetailsInput): void {
      if (!isAnchorId(suggestionId) && !has("details-bad-id-accepted")) throw new BackendError("invalid", "not a suggestion id");
      if (input.reason !== undefined && !has("details-reason-cap-ignored")) checkLength(input.reason, limits.maxReasonChars, "reason");
      if (input.skill !== undefined && !has("details-skill-cap-ignored")) checkLength(input.skill, limits.maxSkillChars, "skill");
      const alternatives = input.alternatives ?? [];
      if (alternatives.length > limits.maxAlternatives && !has("details-alternatives-count-ignored")) throw new BackendError("too-large", "too many alternatives");
      if (!has("details-alternative-cap-ignored")) for (const alternative of alternatives) checkLength(alternative, limits.maxAlternativeChars, "alternative");
    }
    return {
      async put(documentId, suggestionId, input) {
        await tick();
        const refused = mayWrite(documentId);
        if (refused) throw refused;
        const details = detailsOf(documentId);
        const before = details.get(suggestionId);
        const stored: SuggestionDetails = {
          suggestion: suggestionId,
          ...(input.reason === undefined ? (has("details-put-merges") && before?.reason !== undefined ? { reason: before.reason } : {}) : { reason: input.reason }),
          alternatives: [...(input.alternatives ?? (has("details-put-merges") ? before?.alternatives : undefined) ?? [])],
          ...(input.skill === undefined || has("details-skill-dropped") ? (has("details-put-merges") && before?.skill !== undefined ? { skill: before.skill } : {}) : { skill: input.skill }),
          createdAt: clock.now(),
        };
        if (has("details-stored-before-checks")) details.set(suggestionId, stored);
        check(suggestionId, input);
        details.set(suggestionId, stored);
        return structuredClone(stored);
      },
      async get(documentId, suggestionId) {
        await tick();
        const refused = refusal(actor, documentId, "read");
        if (refused) throw refused;
        const found = has("details-ids-in-plain-object") ? (Object.fromEntries(detailsOf(documentId)) as Record<string, SuggestionDetails | undefined>)[suggestionId] : detailsOf(documentId).get(suggestionId);
        if (found === undefined && has("details-missing-is-error")) throw new BackendError("not-found", "no details for this suggestion");
        return found === undefined ? null : has("details-ids-in-plain-object") ? found : structuredClone(found);
      },
      async list(documentId) {
        await tick();
        const refused = refusal(actor, documentId, "read");
        if (refused) throw refused;
        return [...detailsOf(documentId).values()].map((details) => structuredClone(details));
      },
    };
  }

  /** Uploads by address. */
  const assets = new Map<string, { readonly documentId: string; readonly bytes: Uint8Array }>();
  const removedAssets = new Map<string, string>();
  let assetCount = 0;

  function assetStoreFor(actor: Actor): AssetStore {
    const refused = (documentId: string) => (has("asset-reader-may-write") && accessFor(actor, documentId) === "read" ? undefined : refusal(actor, documentId, "edit"));
    return {
      async upload(file, { documentId }) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const error = refused(documentId);
        if (error) throw error;
        const url = `https://memory.invalid/assets/${has("asset-same-bytes-one-address") ? `${documentId}-${bytes.join("-")}` : ++assetCount}`;
        if (!has("asset-not-stored")) assets.set(url, { documentId, bytes });
        return { url };
      },
      async remove(url, { documentId }) {
        await tick();
        const error = refused(documentId);
        if (error) throw error;
        if (has("asset-remove-ignored")) return;
        if (!has("asset-remove-unchecked") && (assets.get(url)?.documentId ?? removedAssets.get(url)) !== documentId) throw new BackendError("not-found", "no upload of this document has that address");
        if (assets.delete(url)) removedAssets.set(url, documentId);
      },
    };
  }

  return {
    assets: (identity) => assetStoreFor(identity.actor),
    readAsset: (url) => assets.get(url)?.bytes ?? null,
    backend(identity) {
      return {
        identity,
        documents: documentStoreFor(identity.actor),
        updates: (documentId) => new MemoryUpdateChannel(documentId, identity.actor),
        presence: (documentId) => new MemoryPresenceChannel(documentId, identity.actor),
        comments: commentStoreFor(identity.actor),
        suggestionDetails: suggestionDetailsStoreFor(identity.actor),
      };
    },
    async restart() {
      for (const log of logs.values()) log.unwritten = [];
      unwrittenDocuments.clear();
      for (const room of rooms.values()) room.peers.clear();
      await tick();
      for (const channels of updateChannels.values()) for (const channel of channels) channel.reconnect();
    },
    async backup(documentId) {
      await tick();
      const log = logOf(documentId);
      const entries = [...log.entries];
      const { counter } = log;
      return {
        async restore() {
          await tick();
          if (has("restore-keeps-incarnation")) {
            logOf(documentId).entries = [...entries];
            return;
          }
          const before = logOf(documentId);
          logs.set(documentId, {
            incarnation: newIncarnation(),
            entries: [...entries],
            counter,
            unwritten: [],
            seen: new Set(),
            totalBytes: 0,
            highestCovered: 0,
            formerIncarnations: [...before.formerIncarnations, before.incarnation],
          });
        },
      };
    },
    drop(channel) {
      if (channel instanceof MemoryPresenceChannel) channel.stop();
    },
  };
}
