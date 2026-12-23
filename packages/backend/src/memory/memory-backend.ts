// Every contract in memory, keeping every rule: a backend for demos, prototypes and tests, and a model for adapters.
import type { Backend } from "../backend.ts";
import type { DocumentStore, LoadedDocument } from "../document-store.ts";
import { BackendError } from "../error.ts";
import type { Identity } from "../identity.ts";
import {
  commentLimits,
  isAnchorId,
  isSuggestionKind,
  suggestionDetailsLimits,
  type AssetStore,
  type Comment,
  type CommentAnchor,
  type CommentStore,
  type CommentThread,
  type SuggestionDetails,
  type SuggestionDetailsInput,
  type SuggestionDetailsStore,
} from "../optional-stores.ts";
import { maxPresenceStateBytes, presenceTiming, type PresenceChannel, type PresencePeer, type PresenceState } from "../presence-channel.ts";
import type { ChannelStatus, UpdateChannel, UpdatesSince } from "../update-channel.ts";
import type { Actor, Doc } from "@molat/engine";
import { systemClock, type Clock } from "./clock.ts";
import { seededRandom } from "./seeded-random.ts";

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

export function createMemoryBackend(options: MemoryBackendOptions = {}): MemoryBackend {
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
  /** The ids of deleted threads, which stay in `threads` so they can be brought back. */
  const deletedThreads = new Set<string>();
  /** What `CommentStore.subscribe` registered: each sends its listener the threads of its document, called after a change to one of them. */
  const threadSubscriptions = new Map<() => void, string>();
  const suggestionDetails = new Map<string, Map<string, SuggestionDetails>>();
  let threadCount = 0;
  let commentCount = 0;
  let versionCount = 0;
  let incarnationCount = 0;
  let draftCount = 0;
  let peerCount = 0;
  let stopSweep: (() => void) | undefined;

  function logOf(documentId: string): UpdateLog {
    let log = logs.get(documentId);
    if (!log) {
      log = { incarnation: newIncarnation(), entries: [], counter: 0 };
      logs.set(documentId, log);
    }
    return log;
  }

  /** The error when the actor lacks what the call needs, else undefined. "credentials" is only a valid sign-in, whatever the document allows. */
  function refusal(actor: Actor, documentId: string, needs: "credentials" | "read" | "edit"): BackendError | undefined {
    const access = accessFor(actor, documentId);
    if (access === "signed-out") return new BackendError("unauthorized", "no valid credentials");
    if (needs === "credentials") return undefined;
    if (access === "none") return new BackendError("forbidden", "no access to this document");
    if (needs === "edit" && access === "read") return new BackendError("forbidden", "read access only");
    return undefined;
  }

  function newIncarnation(): string {
    return `i${(++incarnationCount).toString(36)}${Math.floor(random() * 1e9).toString(36)}`;
  }

  function cursorFor(log: UpdateLog, seq: number): string {
    return `${log.incarnation}:${seq}`;
  }

  /** The `seq` a cursor covers up to, after checking this backend issued it for this incarnation. */
  function parseCursor(log: UpdateLog, cursor: string | null): number {
    if (cursor === null) return 0;
    const match = /^([a-z0-9]{1,40}):(\d{1,15})$/.exec(cursor);
    if (!match || match[1] !== log.incarnation || Number(match[2]) > log.counter) {
      throw new BackendError("invalid", "not a cursor this backend issued for this document");
    }
    return Number(match[2]);
  }

  function store(documentId: string, log: UpdateLog, entry: StoredUpdate): void {
    log.entries.push(entry);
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
    readonly limits = { maxUpdateBytes };
    private readonly statusListeners = new Set<(status: ChannelStatus) => void>();
    private readonly subscribers = new Set<(updates: readonly Uint8Array[]) => void>();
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
      queueMicrotask(() => {
        if (this.isClosed) return;
        const access = accessFor(this.actor, this.documentId);
        if (access === "none" || access === "signed-out") this.setStatus({ state: "offline", error: refusal(this.actor, this.documentId, "read")! });
        else this.setStatus(access === "read" ? { state: "online", isReadOnly: true } : { state: "online" });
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
      if (update.byteLength > maxUpdateBytes) throw new BackendError("too-large", "update over the size limit");
      const log = logOf(this.documentId);
      const entry = { seq: ++log.counter, bytes: update.slice() };
      this.sent.add(entry);
      store(this.documentId, log, entry);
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
          // Live updates carry no cursor: only `loadSince` moves it.
          for (const listener of this.subscribers) listener([entry.bytes]);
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
      const updates = log.entries.filter((entry) => entry.seq > after).map((entry) => entry.bytes);
      return { updates, cursor: cursorFor(log, log.counter) };
    }

    async compact(merged: Uint8Array, upTo: string): Promise<void> {
      if (this.isClosed) return this.afterClose();
      await tick();
      if (this.isClosed) return this.afterClose();
      const refused = refusal(this.actor, this.documentId, "edit");
      if (refused) throw refused;
      const log = logOf(this.documentId);
      const seq = parseCursor(log, upTo);
      log.entries = [{ seq, bytes: merged.slice() }, ...log.entries.filter((stored) => stored.seq > seq)];
    }

    close(): void {
      if (this.isClosed) return;
      this.isClosed = true;
      this.subscribers.clear();
      updateChannels.get(this.documentId)?.delete(this);
      this.setStatus({ state: "closed" });
    }

    private afterClose(): Promise<never> {
      return Promise.reject(new BackendError("offline", "channel closed"));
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
      this.stopRepublish = clock.every(presenceTiming.republishMs, () => this.republish());
    }

    async publish(state: PresenceState | null): Promise<void> {
      if (this.isClosed) throw new BackendError("offline", "channel closed");
      const refused = refusal(this.actor, this.documentId, "read");
      if (refused) throw refused;
      const size = state === null ? 0 : new TextEncoder().encode(JSON.stringify(state)).byteLength;
      if (size > maxPresenceStateBytes) throw new BackendError("too-large", "presence state over the cap");
      this.latest = state;
      this.arrive(state);
    }

    subscribe(listener: (peers: readonly PresencePeer[]) => void): () => void {
      this.listeners.add(listener);
      queueMicrotask(() => this.report());
      return () => void this.listeners.delete(listener);
    }

    close(): void {
      if (this.isClosed) return;
      this.arrive(null);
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
      const peers = [...roomOf(this.documentId).peers.values()].filter((peer) => peer.peerId !== this.peerId);
      for (const listener of this.listeners) listener(peers);
    }

    private republish(): void {
      if (this.latest !== null) this.arrive(this.latest);
    }

    private arrive(state: PresenceState | null): void {
      if (this.isClosed) return;
      const room = roomOf(this.documentId);
      if (state === null) {
        room.peers.delete(this.peerId);
      } else {
        room.peers.set(this.peerId, {
          peerId: this.peerId,
          actor: this.actor,
          isVerified: isIdentityVerified,
          displayName: nameFor(this.actor),
          state,
          updatedAt: clock.now(),
        });
      }
      notify(room);
    }
  }

  function documentStoreFor(actor: Actor): DocumentStore {
    return {
      async load(documentId): Promise<LoadedDocument | null> {
        await tick();
        const refused = refusal(actor, documentId, "read");
        if (refused) throw refused;
        const stored = documents.get(documentId);
        if (!stored) return null;
        const isReadOnly = accessFor(actor, documentId) === "read";
        return { doc: JSON.parse(stored.json) as Doc, version: stored.version, ...(isReadOnly ? { isReadOnly } : {}) };
      },
      async create(doc) {
        await tick();
        const documentId = `draft-${++draftCount}`;
        const json = JSON.stringify(doc);
        if (json.length > maxDocumentBytes) throw new BackendError("too-large", "document over the size limit");
        const version = `v${++versionCount}`;
        documents.set(documentId, { json, version });
        return { documentId, version };
      },
      async save(documentId, doc, baseVersion) {
        await tick();
        const refused = refusal(actor, documentId, "edit");
        if (refused) throw refused;
        const json = JSON.stringify(doc);
        if (json.length > maxDocumentBytes) throw new BackendError("too-large", "document over the size limit");
        const current = documents.get(documentId)?.version ?? null;
        if (current !== baseVersion) throw new BackendError("conflict", "the document changed since that version");
        const version = `v${++versionCount}`;
        documents.set(documentId, { json, version });
        return { version };
      },
    };
  }

  /** The unknown thread's "document": only credentials are checked on it, since no document's access applies. */
  const noDocument = "";

  function snapshot(thread: StoredThread): CommentThread {
    return structuredClone(thread);
  }

  function threadsOf(documentId: string): CommentThread[] {
    return [...threads.values()].filter((thread) => thread.documentId === documentId && !deletedThreads.has(thread.id)).map(snapshot);
  }

  function shownThread(threadId: string): StoredThread | undefined {
    return deletedThreads.has(threadId) ? undefined : threads.get(threadId);
  }

  function threadsChanged(documentId: string): void {
    for (const [report, subscribed] of [...threadSubscriptions]) if (subscribed === documentId) report();
  }

  function checkLength(value: string, max: number, what: string): void {
    if (value.length > max) throw new BackendError("too-large", `${what} over ${max} characters`);
  }

  function commentStoreFor(actor: Actor): CommentStore {
    const checkBody = (body: string) => {
      if (body === "") throw new BackendError("invalid", "a comment needs a body");
      checkLength(body, commentLimits.maxBodyChars, "body");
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
        const thread = shownThread(threadId);
        const refused = thread === undefined ? refusal(actor, noDocument, "credentials") : refusal(actor, thread.documentId, "read");
        if (refused) throw refused;
        return thread === undefined ? null : snapshot(thread);
      },
      async create(documentId, anchor, body) {
        await tick();
        const refused = refusal(actor, documentId, "edit");
        if (refused) throw refused;
        checkLength(anchor.quote, commentLimits.maxQuoteChars, "quote");
        checkLength(anchor.blockId, commentLimits.maxBlockIdChars, "block id");
        checkBody(body);
        const id = `thread-${++threadCount}`;
        const stored: StoredThread = { id, documentId, anchor: { quote: anchor.quote, blockId: anchor.blockId }, comments: [newComment(body)], isResolved: false };
        threads.set(id, stored);
        threadsChanged(documentId);
        return snapshot(stored);
      },
      async reply(threadId, body) {
        await tick();
        const thread = shownThread(threadId);
        const refused = thread === undefined ? refusal(actor, noDocument, "credentials") : refusal(actor, thread.documentId, "edit");
        if (refused) throw refused;
        if (thread === undefined) throw new BackendError("not-found", "no such thread");
        checkBody(body);
        const comment = newComment(body);
        thread.comments.push(comment);
        threadsChanged(thread.documentId);
        return structuredClone(comment);
      },
      async resolve(threadId, isResolved) {
        await tick();
        const thread = shownThread(threadId);
        const refused = thread === undefined ? refusal(actor, noDocument, "credentials") : refusal(actor, thread.documentId, "edit");
        if (refused) throw refused;
        if (thread === undefined) throw new BackendError("not-found", "no such thread");
        thread.isResolved = isResolved;
        threadsChanged(thread.documentId);
      },
      async delete(threadId, isDeleted) {
        await tick();
        const thread = threads.get(threadId);
        const refused = thread === undefined ? refusal(actor, noDocument, "credentials") : refusal(actor, thread.documentId, "edit");
        if (refused) throw refused;
        if (thread === undefined) throw new BackendError("not-found", "no such thread");
        if (isDeleted === deletedThreads.has(threadId)) return;
        if (isDeleted) deletedThreads.add(threadId);
        else deletedThreads.delete(threadId);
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
    const detailsOf = (documentId: string): Map<string, SuggestionDetails> => {
      let details = suggestionDetails.get(documentId);
      if (!details) suggestionDetails.set(documentId, (details = new Map()));
      return details;
    };
    function check(suggestionId: string, input: SuggestionDetailsInput): void {
      if (!isAnchorId(suggestionId)) throw new BackendError("invalid", "not a suggestion id");
      if (input.kind !== undefined) {
        checkLength(input.kind, limits.maxKindChars, "kind");
        if (!isSuggestionKind(input.kind)) throw new BackendError("invalid", "a kind is one line of text");
      }
      if (input.reason !== undefined) checkLength(input.reason, limits.maxReasonChars, "reason");
      if (input.skill !== undefined) checkLength(input.skill, limits.maxSkillChars, "skill");
      const alternatives = input.alternatives ?? [];
      if (alternatives.length > limits.maxAlternatives) throw new BackendError("too-large", "too many alternatives");
      for (const alternative of alternatives) checkLength(alternative, limits.maxAlternativeChars, "alternative");
    }
    return {
      async put(documentId, suggestionId, input) {
        await tick();
        const refused = refusal(actor, documentId, "edit");
        if (refused) throw refused;
        check(suggestionId, input);
        const stored: SuggestionDetails = {
          suggestion: suggestionId,
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(input.reason === undefined ? {} : { reason: input.reason }),
          alternatives: [...(input.alternatives ?? [])],
          ...(input.skill === undefined ? {} : { skill: input.skill }),
          createdAt: clock.now(),
        };
        detailsOf(documentId).set(suggestionId, stored);
        return structuredClone(stored);
      },
      async get(documentId, suggestionId) {
        await tick();
        const refused = refusal(actor, documentId, "read");
        if (refused) throw refused;
        const found = detailsOf(documentId).get(suggestionId);
        return found === undefined ? null : structuredClone(found);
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
    return {
      async upload(file, { documentId }) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const refused = refusal(actor, documentId, "edit");
        if (refused) throw refused;
        const url = `https://memory.invalid/assets/${++assetCount}`;
        assets.set(url, { documentId, bytes });
        return { url };
      },
      async remove(url, { documentId }) {
        await tick();
        const refused = refusal(actor, documentId, "edit");
        if (refused) throw refused;
        if ((assets.get(url)?.documentId ?? removedAssets.get(url)) !== documentId) throw new BackendError("not-found", "no upload of this document has that address");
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
          logs.set(documentId, { incarnation: newIncarnation(), entries: [...entries], counter });
        },
      };
    },
    drop(channel) {
      if (channel instanceof MemoryPresenceChannel) channel.stop();
    },
  };
}
