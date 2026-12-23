import {
  BackendError,
  defaultMaxUpdateBytes,
  defaultTimeoutMs,
  isBackendError,
  type ChannelStatus,
  type Unsubscribe,
  type UpdateChannel,
  type UpdatesSince,
} from "@molat/backend";
import * as Y from "yjs";
import { clearLocalCopy, defaultDatabaseName, LocalStore, LocalStoreError, type CopyState } from "./local-store.ts";
import { batchUnderLimit, splitUnderLimit } from "./update-batches.ts";

export interface LocalCopyOptions {
  documentId: string;
  /** Default: the host's `indexedDB`. Without one, `withLocalCopy` throws `LocalStoreError` ("unavailable"). */
  indexedDB?: IDBFactory | null;
  databaseName?: string;
  /** AES-GCM key: every stored update is encrypted with it. */
  encryptionKey?: CryptoKey | null;
  /** Default: the host's `BroadcastChannel`. `null`, or a host without one, means tabs are not told. */
  BroadcastChannel?: typeof BroadcastChannel | null;
  /** How long a backend call may take before it counts as `offline`. Default `defaultTimeoutMs`. */
  timeoutMs?: number;
}

/** What a tab reports about its local copy, beside the channel's own status. */
export interface LocalCopyStatus {
  /** Updates in the local copy the backend has not confirmed saving. */
  readonly unsentCount: number;
  /** An update is over the size limit: nothing more is sent, and only `discardLocalCopy` (the user's call) ends it. */
  readonly isSendingStopped: boolean;
  /** Unsent updates over `maxUpdateBytes`. They are kept and never sent. */
  readonly oversizedCount: number;
  /** Restore recovery could not send what the backend lost: the user should export the copy. */
  readonly isExportAdvised: boolean;
  /** The copy was discarded (in this tab or another): reload. */
  readonly isDiscarded: boolean;
  /** The limit edits are checked against: the last one the backend stated, else `defaultMaxUpdateBytes`. */
  readonly maxUpdateBytes: number;
  /**
   * Whether the backend takes this user's edits: as it last said, also in an earlier visit, or as it last answered an
   * edit. Null when it never said.
   */
  readonly canEdit: boolean | null;
  /** The last error from reading or writing the local copy, if any. */
  readonly storageError: Error | null;
}

/** The result of `recoverFromRestore`. */
export interface RestoreRecovery {
  /** What the backend holds now (a `loadSince(null)`), to apply to the document. */
  readonly updates: readonly Uint8Array[];
  readonly cursor: string;
  /** False when the local state could not be sent (over the limit): the copy is kept, export it. */
  readonly isRestored: boolean;
}

export interface LocalCopyExport {
  /** Everything in the local copy as one update: `Y.applyUpdate(doc, update)` rebuilds the document. */
  readonly update: Uint8Array;
}

/** An `UpdateChannel` that keeps a local copy and follows the size rules of the backend contract. */
export interface LocalCopyChannel extends UpdateChannel {
  readonly copyStatus: LocalCopyStatus;
  onCopyStatus(listener: (status: LocalCopyStatus) => void): Unsubscribe;
  /**
   * Checks one edit as it is made, against the last known limit (also while offline). A large edit is sent in
   * parts under the limit; a `too-large` error means that can't be done (one run of text is over it by itself), and the
   * editor refuses the edit before it enters the document. `send` runs the same check.
   */
  checkUpdate(update: Uint8Array): BackendError | null;
  /**
   * For a `loadSince` that rejected with `invalid`: loads from null, then sends the diff of the local copy against it,
   * in updates under the limit. An editor that holds the document can do the same itself with `send`.
   */
  recoverFromRestore(): Promise<RestoreRecovery>;
  /** The whole local copy as one update, for the user to keep when it can't be sent. */
  exportLocalCopy(): Promise<LocalCopyExport>;
  /** Deletes the local copy, in every tab. Only the user's explicit choice calls this; nothing here does it by itself. */
  discardLocalCopy(): Promise<void>;
  /** Stops sending at once. Resolves when every update passed to `send` is in the local copy (or could not be stored). */
  close(): Promise<void>;
}

/** Updates from the backend larger than this are not kept locally (they are still passed on). */
const maxKeptUpdateBytes = 16 * 1024 * 1024;
/** Saved updates are merged into one record after this many are added. */
const compactAfterSaved = 64;
const firstRetryMs = 1000;
const maxRetryMs = 30_000;

/** Messages between tabs that share one local copy. Other tabs' messages are untrusted: only these two shapes are read. */
type CopyMessage = { type: "sending-stopped"; isRefused: boolean } | { type: "discarded" };

function readCopyMessage(data: unknown): CopyMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const type = (data as { type?: unknown }).type;
  if (type === "sending-stopped") return { type, isRefused: (data as { isRefused?: unknown }).isRefused === true };
  if (type === "discarded") return { type };
  return null;
}

interface UnsentUpdate {
  key: IDBValidKey;
  bytes: Uint8Array;
}

const retryableKinds: ReadonlySet<string> = new Set(["offline", "unavailable", "rate-limited"]);

/**
 * Wraps any `UpdateChannel` with a local copy in IndexedDB (docs/backend/update-channel.md):
 * - `send` stores the update locally first, then sends what the backend hasn't saved, in updates of at most
 *   `maxUpdateBytes` (stored updates are batched, never merged into one diff over the limit);
 * - an update over the limit is kept, never sent, and stops sending (later edits depend on it); other tabs are told;
 * - the limit is learned from the channel and kept with the copy, `defaultMaxUpdateBytes` until then;
 * - every update from the backend is kept too, so the copy holds the whole document for restore recovery.
 */
export async function withLocalCopy(channel: UpdateChannel, options: LocalCopyOptions): Promise<LocalCopyChannel> {
  const factory = options.indexedDB !== undefined ? options.indexedDB : typeof indexedDB === "object" ? indexedDB : null;
  if (!factory) throw new LocalStoreError("unavailable", "IndexedDB is not available");
  const databaseName = options.databaseName ?? defaultDatabaseName;
  const store = await LocalStore.open(options.documentId, { indexedDB: factory, databaseName, encryptionKey: options.encryptionKey ?? null });
  try {
    const records = await store.loadRecords();
    const state = await store.readCopyState();
    const unsent = records.filter((record) => !record.isSaved).map(({ key, bytes }) => ({ key, bytes }));
    const BroadcastClass = options.BroadcastChannel !== undefined ? options.BroadcastChannel : typeof BroadcastChannel === "function" ? BroadcastChannel : null;
    return new LocalCopy(channel, store, { factory, databaseName, documentId: options.documentId, BroadcastClass, timeoutMs: options.timeoutMs ?? defaultTimeoutMs }, unsent, state);
  } catch (error) {
    store.close();
    throw error;
  }
}

interface LocalCopySetup {
  factory: IDBFactory;
  databaseName: string;
  documentId: string;
  BroadcastClass: typeof BroadcastChannel | null;
  timeoutMs: number;
}

class LocalCopy implements LocalCopyChannel {
  private readonly channel: UpdateChannel;
  private readonly store: LocalStore;
  private readonly setup: LocalCopySetup;
  private readonly statusListeners = new Set<(status: ChannelStatus) => void>();
  private readonly copyListeners = new Set<(status: LocalCopyStatus) => void>();
  private readonly tabs: BroadcastChannel | null = null;
  private readonly stopWatchingChannel: Unsubscribe;
  private unsent: UnsentUpdate[];
  private learnedLimit: number | null;
  private isSendingStopped: boolean;
  /** The backend refused an update as too large: sending stays stopped even with no update over the local limit queued. */
  private isSendingRefused: boolean;
  private canEdit: boolean | null;
  /** What the channel says about access while it is online, or null. A refused edit can know better, until it says more. */
  private stated: { readonly isReadOnly: boolean } | null = null;
  private isDiscarded = false;
  private isClosed = false;
  private isExportAdvised = false;
  private storageError: Error | null = null;
  private flushQueue: Promise<void> = Promise.resolve();
  private storeQueue: Promise<void> = Promise.resolve();
  /** Updates on their way into the local copy: `close` waits for them. */
  private readonly storing = new Set<Promise<IDBValidKey>>();
  private closing: Promise<void> | null = null;
  private savedSinceCompaction = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryCount = 0;

  constructor(channel: UpdateChannel, store: LocalStore, setup: LocalCopySetup, unsent: UnsentUpdate[], state: CopyState) {
    this.channel = channel;
    this.store = store;
    this.setup = setup;
    this.unsent = unsent;
    this.learnedLimit = state.maxUpdateBytes;
    this.isSendingStopped = state.isSendingStopped;
    this.isSendingRefused = state.isSendingRefused;
    this.canEdit = state.canEdit;
    if (setup.BroadcastClass) {
      try {
        const tabs = new setup.BroadcastClass(`molat-offline-copy/${setup.databaseName}/${setup.documentId}`);
        tabs.onmessage = (event: MessageEvent) => this.onTabMessage(event.data);
        this.tabs = tabs;
      } catch {
        this.tabs = null;
      }
    }
    this.stopWatchingChannel = channel.onStatus((status) => {
      this.limit();
      this.noteStatedAccess(status);
      this.emitStatus(status);
      if (status.state === "online" && this.unsent.length > 0) void this.flush().catch(() => undefined);
    });
    this.limit();
    this.noteStatedAccess(channel.status);
    if (channel.status.state === "online" && this.unsent.length > 0) void this.flush().catch(() => undefined);
  }

  get status(): ChannelStatus {
    return this.overlay(this.channel.status);
  }

  get limits(): { readonly maxUpdateBytes: number } {
    return { maxUpdateBytes: this.limit() };
  }

  get copyStatus(): LocalCopyStatus {
    const limit = this.limit();
    return {
      unsentCount: this.unsent.length,
      isSendingStopped: this.isSendingStopped,
      oversizedCount: this.unsent.filter((update) => update.bytes.byteLength > limit).length,
      isExportAdvised: this.isExportAdvised,
      isDiscarded: this.isDiscarded,
      maxUpdateBytes: limit,
      canEdit: this.canEdit,
      storageError: this.storageError,
    };
  }

  onStatus(listener: (status: ChannelStatus) => void): Unsubscribe {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  onCopyStatus(listener: (status: LocalCopyStatus) => void): Unsubscribe {
    this.copyListeners.add(listener);
    return () => {
      this.copyListeners.delete(listener);
    };
  }

  /**
   * The update as updates under the limit that together say the same (a long document pasted at once is one large
   * update), or as it is when it is small enough, can't be read, or has a part that is over the limit by itself.
   */
  private partsOf(update: Uint8Array): Uint8Array[] {
    const limit = this.limit();
    if (update.byteLength <= limit) return [update];
    try {
      const parts = splitUnderLimit(update, limit);
      return parts.length > 0 && parts.every((part) => part.byteLength <= limit) ? parts : [update];
    } catch {
      return [update];
    }
  }

  checkUpdate(update: Uint8Array): BackendError | null {
    return this.partsOf(update).some((part) => part.byteLength > this.limit())
      ? new BackendError("too-large", `the edit is ${update.byteLength} bytes, over the limit of ${this.limit()}`)
      : null;
  }

  async send(update: Uint8Array): Promise<void> {
    if (this.isClosed) throw new BackendError("offline", "the channel is closed");
    if (this.isDiscarded) throw new BackendError("unavailable", "the local copy was discarded: reload the document");
    if (!(update instanceof Uint8Array)) throw new BackendError("invalid", "an update must be a Uint8Array");
    // Stored first, whatever happens next: an edit is never dropped, even one over the limit.
    // Every part joins the queue at once, so an edit made meanwhile comes after all of them.
    await Promise.all(this.partsOf(update).map((part) => this.keepUnsent(part)));
    await this.flush();
  }

  /** Stores one update in the local copy and queues it for sending, unless it is queued already. */
  private async keepUnsent(update: Uint8Array): Promise<void> {
    if (this.unsent.some((unsent) => sameBytes(unsent.bytes, update))) return;
    let key: IDBValidKey;
    const stored = this.store.appendRecord(update, false);
    this.storing.add(stored);
    try {
      key = await stored;
    } catch (error) {
      this.noteStorageError(error);
      throw new BackendError("unavailable", "the update could not be stored in the local copy", { cause: error });
    } finally {
      this.storing.delete(stored);
    }
    this.unsent.push({ key, bytes: update });
    if (this.checkUpdate(update)) await this.stopSending();
    this.emitCopy();
  }

  subscribe(listener: (updates: readonly Uint8Array[]) => void): Unsubscribe {
    return this.channel.subscribe((updates) => {
      this.keep(updates);
      listener(updates);
    });
  }

  async loadSince(cursor: string | null): Promise<UpdatesSince> {
    if (this.isClosed) throw new BackendError("offline", "the channel is closed");
    const loaded = await withTimeout(Promise.resolve().then(() => this.channel.loadSince(cursor)), this.setup.timeoutMs);
    this.keep(loaded.updates);
    return loaded;
  }

  get compact(): UpdateChannel["compact"] {
    const compact = this.channel.compact;
    return compact ? (merged, upTo) => compact.call(this.channel, merged, upTo) : undefined;
  }

  async recoverFromRestore(): Promise<RestoreRecovery> {
    if (this.isClosed) throw new BackendError("offline", "the channel is closed");
    // In the send queue: a retry or another send never overlaps it, and it reads the backend and the copy once the
    // sends before it are done, so it never resends what they just sent.
    const run = this.flushQueue.then(() => this.sendRecovered());
    this.flushQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async sendRecovered(): Promise<RestoreRecovery> {
    const loaded = await this.loadSince(null);
    if (this.isDiscarded) throw new BackendError("unavailable", "the local copy was discarded: reload the document");
    await this.storeQueue;
    const records = await this.store.loadRecords();
    let pieces: Uint8Array[];
    try {
      const loadedVector = loaded.updates.length > 0 ? Y.encodeStateVectorFromUpdate(Y.mergeUpdates([...loaded.updates])) : Y.encodeStateVector(new Y.Doc());
      pieces = records.map((record) => Y.diffUpdate(record.bytes, loadedVector)).filter(holdsChanges);
    } catch (error) {
      throw new BackendError("invalid", "the updates the backend returned could not be read", { cause: error });
    }
    const result = { updates: loaded.updates, cursor: loaded.cursor };
    const batched = batchUnderLimit(pieces, this.limit());
    if (this.isSendingStopped || batched.tooLarge || batched.unreadable) {
      // Not split further, and not sent: the copy stays and the user is offered export.
      if (batched.tooLarge) await this.stopSending();
      this.isExportAdvised = true;
      this.emitAll();
      return { ...result, isRestored: false };
    }
    for (const batch of batched.batches) await this.sendToChannel(batch);
    const sentKeys = new Set(records.filter((record) => !record.isSaved).map((record) => record.key));
    this.unsent = this.unsent.filter((update) => !sentKeys.has(update.key));
    await this.store.markSaved([...sentKeys]).catch((error) => this.noteStorageError(error));
    this.isExportAdvised = false;
    this.emitCopy();
    return { ...result, isRestored: true };
  }

  async exportLocalCopy(): Promise<LocalCopyExport> {
    const records = await this.store.loadRecords();
    return { update: records.length > 0 ? Y.mergeUpdates(records.map((record) => record.bytes)) : Y.encodeStateAsUpdate(new Y.Doc()) };
  }

  async discardLocalCopy(): Promise<void> {
    if (this.isDiscarded) return;
    await clearLocalCopy({ documentId: this.setup.documentId }, { indexedDB: this.setup.factory, databaseName: this.setup.databaseName, force: true });
    this.markDiscarded();
    this.broadcast({ type: "discarded" });
  }

  close(): Promise<void> {
    this.closing ??= this.closeOnce();
    return this.closing;
  }

  private async closeOnce(): Promise<void> {
    this.isClosed = true;
    this.clearRetry();
    this.channel.close();
    this.emitAll();
    this.stopWatchingChannel();
    try {
      this.tabs?.close();
    } catch {
      // already closed
    }
    this.statusListeners.clear();
    this.copyListeners.clear();
    await Promise.allSettled([...this.storing, this.storeQueue]);
    this.store.close();
  }

  /** The limit edits are checked against; it also keeps what the channel states with the copy. */
  private limit(): number {
    const stated = this.channel.status.limits?.maxUpdateBytes ?? this.channel.limits?.maxUpdateBytes;
    if (!this.isClosed && typeof stated === "number" && Number.isSafeInteger(stated) && stated > 0 && stated !== this.learnedLimit) {
      this.learnedLimit = stated;
      this.store.saveCopyState({ maxUpdateBytes: stated }).catch((error) => this.noteStorageError(error));
    }
    return this.learnedLimit ?? defaultMaxUpdateBytes;
  }

  private noteStatedAccess({ state, isReadOnly, error }: ChannelStatus): void {
    const stated = state === "online" ? { isReadOnly: isReadOnly === true } : null;
    // Repeating itself while online is no news: a refused edit since then counts for more.
    const isNews = stated !== null && this.stated?.isReadOnly !== stated.isReadOnly;
    this.stated = stated;
    if (isNews) this.setCanEdit(!stated.isReadOnly);
    else if (isReadOnly === true || error?.kind === "forbidden") this.setCanEdit(false);
  }

  private setCanEdit(canEdit: boolean): void {
    if (this.isClosed || this.canEdit === canEdit) return;
    this.canEdit = canEdit;
    this.storeQueue = this.storeQueue.then(() => this.store.saveCopyState({ canEdit })).catch((error) => this.noteStorageError(error));
    this.emitCopy();
  }

  private overlay(status: ChannelStatus): ChannelStatus {
    const limits = { ...status.limits, maxUpdateBytes: this.limit() };
    return this.isSendingStopped ? { ...status, limits, error: this.stoppedError() } : { ...status, limits };
  }

  private stoppedError(): BackendError {
    return new BackendError("too-large", "an update is over the size limit: sending is stopped and the local copy is kept");
  }

  /** Runs the sends one after another, so each `send` call sees the ones before it. */
  private flush(): Promise<void> {
    const run = this.flushQueue.then(() => this.sendUnsent());
    this.flushQueue = run.then(
      () => {
        this.retryCount = 0;
      },
      (error: unknown) => this.scheduleRetry(error),
    );
    return run;
  }

  /**
   * Sends every unsent update, in order, in groups whose merged batches are at most the limit. The first update over
   * the limit is the stop point: everything before it is sent, then sending stops there.
   */
  private async sendUnsent(): Promise<void> {
    for (;;) {
      if (this.isClosed) throw new BackendError("offline", "the channel is closed");
      if (this.isDiscarded) throw new BackendError("unavailable", "the local copy was discarded: reload the document");
      if (this.isSendingRefused) throw this.stoppedError();
      const limit = this.limit();
      const stopIndex = this.unsent.findIndex((update) => update.bytes.byteLength > limit);
      if (stopIndex === 0) {
        await this.stopSending();
        throw this.stoppedError();
      }
      // Stopped with no update over the limit here: another tab stopped.
      if (this.isSendingStopped && stopIndex === -1) throw this.stoppedError();
      const sendable = stopIndex === -1 ? this.unsent.length : stopIndex;
      if (sendable === 0) return;
      let end = 0;
      let bytes = 0;
      while (end < sendable && bytes + this.unsent[end]!.bytes.byteLength <= limit) {
        bytes += this.unsent[end]!.bytes.byteLength;
        end += 1;
      }
      const group = this.unsent.slice(0, end);
      const { batches, unreadable } = batchUnderLimit(
        group.map((update) => update.bytes),
        limit,
      );
      if (unreadable) throw new BackendError("invalid", "an update in the local copy could not be read", { cause: unreadable });
      for (const batch of batches) await this.sendToChannel(batch);
      const sentKeys = new Set(group.map((update) => update.key));
      this.unsent = this.unsent.filter((update) => !sentKeys.has(update.key));
      this.emitCopy();
      this.keepSaved(group.map((update) => update.key));
    }
  }

  /** One `send` to the channel, with its own timeout. A `too-large` answer stops sending for good. */
  private async sendToChannel(update: Uint8Array): Promise<void> {
    try {
      await withTimeout(Promise.resolve().then(() => this.channel.send(update)), this.setup.timeoutMs);
    } catch (error) {
      const failure = isBackendError(error) ? error : new BackendError("unavailable", "the channel's send failed", { cause: error });
      if (failure.kind === "too-large") await this.stopSending(true);
      if (failure.kind === "forbidden") this.setCanEdit(false);
      throw failure;
    }
    if (!this.stated?.isReadOnly) this.setCanEdit(true);
  }

  /** Records that the backend saved these updates, and merges saved ones now and then. Errors only show in the status. */
  private keepSaved(keys: IDBValidKey[]): void {
    this.storeQueue = this.storeQueue
      .then(() => this.store.markSaved(keys))
      .then(() => this.compactIfNeeded(keys.length))
      .catch((error) => this.noteStorageError(error));
  }

  /** Keeps updates that came from the backend, so the copy holds the whole document. Others' bytes are untrusted. */
  private keep(updates: readonly Uint8Array[]): void {
    if (this.isClosed || this.isDiscarded) return;
    const valid: Uint8Array[] = [];
    for (const update of updates) {
      if (!(update instanceof Uint8Array) || update.byteLength > maxKeptUpdateBytes) continue;
      try {
        Y.decodeUpdate(update);
      } catch {
        continue;
      }
      valid.push(update);
    }
    if (valid.length === 0) return;
    this.storeQueue = this.storeQueue
      .then(async () => {
        for (const update of valid) await this.store.appendRecord(update, true);
        await this.compactIfNeeded(valid.length);
      })
      .catch((error) => this.noteStorageError(error));
  }

  private async compactIfNeeded(added: number): Promise<void> {
    this.savedSinceCompaction += added;
    if (this.savedSinceCompaction < compactAfterSaved) return;
    this.savedSinceCompaction = 0;
    await this.store.compactSaved();
  }

  /** Stops sending for good, keeps that with the copy, and tells the other tabs so none sends the update. */
  private async stopSending(isRefused = false): Promise<void> {
    if (this.isSendingStopped && (!isRefused || this.isSendingRefused)) return;
    this.isSendingStopped = true;
    if (isRefused) this.isSendingRefused = true;
    this.broadcast({ type: "sending-stopped", isRefused: this.isSendingRefused });
    this.emitAll();
    await this.store.saveCopyState({ isSendingStopped: true, ...(this.isSendingRefused ? { isSendingRefused: true } : {}) }).catch((error) => this.noteStorageError(error));
  }

  private scheduleRetry(error: unknown): void {
    if (this.isClosed || this.retryTimer !== null || this.unsent.length === 0) return;
    if (!isBackendError(error)) return;
    // Refused by a channel that hasn't said this user may only read: it may not say either when the access is back.
    const isUnstatedRefusal = error.kind === "forbidden" && this.stated?.isReadOnly === false;
    if (!isUnstatedRefusal && !retryableKinds.has(error.kind)) return;
    const delay = error.retryAfterMs ?? (isUnstatedRefusal ? maxRetryMs : Math.min(maxRetryMs, firstRetryMs * 2 ** this.retryCount));
    this.retryCount += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.flush().catch(() => undefined);
    }, delay);
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private onTabMessage(data: unknown): void {
    const message = readCopyMessage(data);
    if (!message) return;
    if (message.type === "sending-stopped") {
      this.isSendingStopped = true;
      if (message.isRefused) this.isSendingRefused = true;
      this.emitAll();
    } else {
      this.markDiscarded();
    }
  }

  private markDiscarded(): void {
    this.isDiscarded = true;
    this.unsent = [];
    this.clearRetry();
    this.emitAll();
  }

  private broadcast(message: CopyMessage): void {
    try {
      this.tabs?.postMessage(message);
    } catch {
      // the tabs can't be told; each still checks the limit itself
    }
  }

  private noteStorageError(error: unknown): void {
    this.storageError = error instanceof Error ? error : new Error(String(error));
    if (!this.isClosed) this.emitCopy();
  }

  private emitStatus(status: ChannelStatus): void {
    const next = this.overlay(status);
    for (const listener of [...this.statusListeners]) {
      try {
        listener(next);
      } catch {
        // a listener's error is its own
      }
    }
  }

  private emitCopy(): void {
    const next = this.copyStatus;
    for (const listener of [...this.copyListeners]) {
      try {
        listener(next);
      } catch {
        // a listener's error is its own
      }
    }
  }

  private emitAll(): void {
    this.emitStatus(this.channel.status);
    this.emitCopy();
  }
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i++) if (left[i] !== right[i]) return false;
  return true;
}

/** False for a diff that adds nothing: no items and no deletions. */
function holdsChanges(update: Uint8Array): boolean {
  const { structs, ds } = Y.decodeUpdate(update);
  return structs.length > 0 || ds.clients.size > 0;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BackendError("offline", "the backend did not answer in time")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
