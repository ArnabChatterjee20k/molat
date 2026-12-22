import * as awarenessProtocol from "y-protocols/awareness";
import * as Y from "yjs";
import {
  applyRemoteUpdate,
  awarenessUpdateClients,
  readStateVector,
  ServerConnection,
  type ConnectionState,
  type ConnectionTiming,
  type RateLimit,
  type TokenSource,
} from "./connection.ts";
import {
  clearChannelName,
  defaultDatabaseName,
  LocalStore,
  LocalStoreError,
  type ClearMessage,
  type SyncProgress,
} from "./local-store.ts";
import { detectPlatform, type Platform } from "./platform.ts";
import { Leadership, maxReportedTabs, TabChannel, type SharedSyncState, type TabMessage } from "./tabs.ts";

/**
 * - `offline`: not connected; edits are kept locally and sent on reconnect.
 * - `connecting`: opening the connection.
 * - `syncing`: connected, some edits are not confirmed by the server yet.
 * - `synced`: connected, and the server has applied every edit to its in-memory copy. It writes that copy
 *   to durable storage shortly after (molat-server batches writes, about 200 ms), so wait a moment after
 *   `synced` before deleting the local copy.
 * - `error`: see `error`; local edits are still kept in memory.
 */
export type SyncStatus = "offline" | "connecting" | "syncing" | "synced" | "error";

/**
 * - `read-only`: the server lowered this user's role and refused an edit. The provider stays connected read-only:
 *   it keeps receiving updates, sends no edits, and keeps local edits as pending (they are not on the server).
 * - `unauthorized`: the server revoked access (4401), and a fresh token was refused too. It no longer connects;
 *   ask the user to sign in again, then open a new provider. Local edits stay in the local copy.
 * - `invalid-token`: `token` returned a value with characters a WebSocket subprotocol can't carry (it must use RFC 7230
 *   token characters; base64url and JWTs are fine). It no longer connects; fix the token source and open a new provider.
 * - `refused`: the server closed with a code that means "don't retry" (4400-4499) and has no other rule here. It no
 *   longer connects; local edits stay in the local copy, counted as pending.
 * - `document-too-large`: the server refused an edit that would make the document too large (4413), or a message
 *   over its size limit (1009), which an offline backlog sent in one message can be. It stops
 *   reconnecting and keeps every edit in the local copy, counted as pending. Deleting content (here or in
 *   another client) and then calling `reconnect()` may make room.
 * - `local-copy-unreadable`: the local copy was written with another encryption key (or none); nothing is written to it.
 * - `local-copy-cleared`: `clearLocalCopy` deleted the local copy (sign-out) while this provider had it open; nothing more is written.
 * - `storage-full`: the storage quota is used up even after compacting; edits are kept in memory and retried on the next one.
 * - `storage-unavailable`: IndexedDB is missing or failing; edits are not kept across reloads.
 */
export type SyncErrorCode =
  | "read-only"
  | "unauthorized"
  | "invalid-token"
  | "refused"
  | "document-too-large"
  | "local-copy-unreadable"
  | "local-copy-cleared"
  | "storage-full"
  | "storage-unavailable";

export interface SyncError {
  code: SyncErrorCode;
  message: string;
}

export interface OfflineProviderOptions {
  documentId: string;
  doc: Y.Doc;
  /** molat-server base URL (ws: or wss:). Leave out to keep the document local only. */
  url?: string;
  /**
   * Sent as the `molat.token.<token>` subprotocol, so it must use RFC 7230 token characters (base64url and JWTs
   * do). A function is called before every connection attempt. Never logged.
   */
  token?: TokenSource;
  /** Presence for this tab. Created for the doc when left out. */
  awareness?: awarenessProtocol.Awareness;
  /** AES-GCM key (e.g. derived from the session) to encrypt the local copy with. */
  encryptionKey?: CryptoKey | null;
  databaseName?: string;
  /** Compact the stored updates after this many new ones since the last compaction. Default 200. */
  compactAfterUpdates?: number;
  /** Also merge them after this long without a write. Default 10 s. */
  compactWhenIdleMs?: number;
  timing?: Partial<ConnectionTiming & { leaderLeaseMs: number }>;
  /** Host APIs; each defaults to the global one. Pass `null` for one to run without it. */
  platform?: Partial<Platform>;
}

const defaultTiming: ConnectionTiming & { leaderLeaseMs: number } = {
  initialRetryDelayMs: 500,
  maxRetryDelayMs: 30_000,
  heartbeatIntervalMs: 15_000,
  replyTimeoutMs: 10_000,
  confirmDelayMs: 100,
  authorizationRetryWindowMs: 60_000,
  rateLimitDelayMs: 5_000,
  leaderLeaseMs: 3_000,
};

/** Origins of the updates the provider applies itself. */
const storeOrigin = Symbol("molat-offline/store");
const serverOrigin = Symbol("molat-offline/server");
/** An edit made in another tab. */
const tabEditOrigin = Symbol("molat-offline/tab-edit");
/** A server update another tab relayed. */
const tabRelayOrigin = Symbol("molat-offline/tab-relay");

/**
 * Keeps a Y.Doc in IndexedDB, in step with the other tabs that have it open, and synced with
 * molat-server whenever there is a connection. One tab per document owns the connection.
 */
export class OfflineProvider {
  readonly documentId: string;
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  /** Resolves once the local copy is in `doc` (or could not be read; see `error`). */
  readonly whenLoaded: Promise<void>;

  private readonly options: OfflineProviderOptions;
  private readonly platform: Platform;
  private readonly timing: typeof defaultTiming;
  private readonly tabId: string;
  private readonly channel: TabChannel | null;
  private readonly leadership: Leadership;
  private readonly ownsAwareness: boolean;
  private readonly listeners = new Set<() => void>();
  private readonly cleanups: (() => void)[] = [];
  private store: LocalStore | null = null;
  private connection: ServerConnection | null = null;
  /** Writes to the store, one at a time. */
  private writes: Promise<void>;
  private recordCount = 0;
  /** Records left by the last compaction: a large document compacts into several, each under the record limit. */
  private recordsAfterCompaction = 0;
  /** A write failed, so the store lacks something `doc` has; the next write stores the whole state. */
  private isLocalCopyBehind = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private progressTimer: ReturnType<typeof setTimeout> | undefined;
  private progress: SyncProgress = { editCount: 0, confirmedCount: 0, lastSyncedAt: null };
  /** The leader's state, as last heard (followers only). */
  private sharedState: SharedSyncState | null = null;
  private localError: SyncError | null = null;
  /** Awareness client ids of this browser's other tabs. */
  private readonly tabClients = new Set<number>();
  private isLoadedFromStore = false;
  /** Leader and set up: its counts are the document's counts. False while taking over. */
  private isLeading = false;
  /** Edits counted while taking over, added once the previous leader's counts are loaded. */
  private editsWhileTakingOver = 0;
  /** This tab's own edits so far; each broadcast edit carries its number. */
  private ownEditCount = 0;
  /** The number of the last edit this tab applied from each other tab (reported by the leader). */
  private readonly appliedEditsByTab = new Map<string, number>();
  /** How many of this tab's edits the leader has applied, as last reported. */
  private ownEditsAppliedByLeader = 0;
  private isStateBroadcastQueued = false;
  private wholeStateTimer: ReturnType<typeof setTimeout> | undefined;
  private wholeStateFailures = 0;
  /** Called on every confirmation and connection change while `destroy` waits for the server. */
  private readonly confirmationWaiters = new Set<() => void>();
  private closing: Promise<void> | null = null;
  /** The server's last rate limit, as stored; a new connection waits it out. */
  private rateLimit: RateLimit | null = null;
  /** Stored uncounted edits seen on load and not folded in by a save yet; counted as pending meanwhile. */
  private unfoldedUncounted = 0;
  private isDestroyed = false;

  constructor(options: OfflineProviderOptions) {
    this.options = options;
    this.documentId = options.documentId;
    this.doc = options.doc;
    this.ownsAwareness = !options.awareness;
    this.awareness = options.awareness ?? new awarenessProtocol.Awareness(options.doc);
    this.platform = { ...detectPlatform(), ...options.platform };
    this.timing = { ...defaultTiming, ...options.timing };
    this.tabId = crypto.randomUUID();
    const name = `molat-offline/${options.databaseName ?? defaultDatabaseName}/${options.documentId}`;
    this.channel = this.platform.BroadcastChannel ? new TabChannel(this.platform.BroadcastChannel, name) : null;
    this.leadership = new Leadership({
      name,
      tabId: this.tabId,
      locks: this.platform.locks,
      channel: this.channel,
      leaseMs: this.timing.leaderLeaseMs,
      onChange: (isLeader) => void this.onLeadershipChange(isLeader),
    });

    const onUpdate = (update: Uint8Array, origin: unknown) => this.onDocumentUpdate(update, origin);
    this.doc.on("update", onUpdate);
    this.cleanups.push(() => this.doc.off("update", onUpdate));
    const onAwareness = (change: AwarenessChange, origin: unknown) => this.onAwarenessUpdate(change, origin);
    this.awareness.on("update", onAwareness);
    this.cleanups.push(() => this.awareness.off("update", onAwareness));
    if (this.channel) this.cleanups.push(this.channel.listen((message) => this.onTabMessage(message)));
    this.watchClears();
    this.watchNetwork();

    this.whenLoaded = this.load();
    this.writes = this.whenLoaded;
    void this.whenLoaded.then(() => {
      if (this.isDestroyed) return;
      this.channel?.post({ type: "sync-request", tabId: this.tabId, stateVector: Y.encodeStateVector(this.doc) });
      this.channel?.post({ type: "sync-state-request" });
      this.leadership.start();
    });
  }

  get status(): SyncStatus {
    if (this.error) return "error";
    const connection = this.connectionState;
    if (connection === "connecting") return "connecting";
    if (connection === "syncing") return "syncing";
    if (connection === "open") return this.pendingChanges > 0 ? "syncing" : "synced";
    // Taking over the connection, or waiting to hear from the tab that has it.
    const isWaiting = this.leadership.isLeader || (this.sharedState === null && this.channel !== null);
    return !this.isLeading && isWaiting ? "connecting" : "offline";
  }

  /**
   * Edits the server has not confirmed yet. The tab that owns the connection counts them; another tab adds
   * its own edits the leader hasn't reported applying, so it never shows fewer than are really pending.
   */
  get pendingChanges(): number {
    if (this.leadership.isLeader) {
      const counted = Math.max(0, this.progress.editCount - this.progress.confirmedCount);
      return Math.min(Number.MAX_SAFE_INTEGER, counted + this.editsWhileTakingOver + this.unfoldedUncounted);
    }
    const unseenOwnEdits = Math.max(0, this.ownEditCount - this.ownEditsAppliedByLeader);
    return (this.sharedState?.pendingChanges ?? 0) + unseenOwnEdits;
  }

  /** Epoch ms when the server last confirmed every edit, or null if it never has. */
  get lastSyncedAt(): number | null {
    if (this.leadership.isLeader) return this.progress.lastSyncedAt;
    return this.sharedState?.lastSyncedAt ?? null;
  }

  get error(): SyncError | null {
    if (this.localError) return this.localError;
    const state = this.connectionState;
    if (state === "unauthorized") return { code: "unauthorized", message: "the server no longer accepts this user; sign in again" };
    if (state === "invalid-token") {
      return { code: "invalid-token", message: "the token has characters a WebSocket subprotocol can't carry; use base64url" };
    }
    if (state === "too-large") {
      return { code: "document-too-large", message: "the server refused an edit that would make the document too large" };
    }
    if (this.isReadOnly) return { code: "read-only", message: "the server does not accept edits from this client" };
    if (state === "refused") return { code: "refused", message: "the server refused this client and asked it not to retry" };
    return null;
  }

  /**
   * True once the server refused an edit because this user may only read (4403): edits are no longer sent.
   * Then call `setCanWrite(false)` on the editor's binding. A new connection (a reload, or another tab taking
   * over) starts at false again, so false doesn't say the user may edit; take that from the role the host knows.
   */
  get isReadOnly(): boolean {
    if (this.isLeading) return this.connection?.isReadOnly ?? false;
    if (this.leadership.isLeader) return false;
    return this.sharedState?.isReadOnly ?? false;
  }

  /** True when this tab owns the server connection for the document. */
  get isLeader(): boolean {
    return this.leadership.isLeader;
  }

  /** Calls `listener` whenever status, pending changes, last sync time or error change. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Connects again after the server refused an edit as too large (`document-too-large`), e.g. once content
   * was deleted. Works from any tab: the tab that owns the connection retries it. No-op in other states.
   */
  reconnect(): void {
    if (this.closing) return;
    if (this.isLeading) this.connection?.retry();
    else this.channel?.post({ type: "reconnect" });
  }

  /**
   * Stops syncing and waits for pending local writes. If this tab owns the connection and the server is
   * connected, it first waits (at most `replyTimeoutMs`) for the server to confirm edits already sent, so
   * the stored count is right for `clearLocalCopy`. Offline it closes at once. The local copy stays.
   * Every call returns the same promise.
   */
  destroy(): Promise<void> {
    this.closing ??= this.close();
    return this.closing;
  }

  private async close(): Promise<void> {
    awarenessProtocol.removeAwarenessStates(this.awareness, [this.awareness.clientID], "local");
    // Still listening and relaying: give the server (through the leader, from a follower) a moment to
    // confirm this tab's edits, and the edits other tabs make meanwhile, so the stored count is right.
    await this.waitForConfirmation();
    this.isDestroyed = true;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.connection?.stop();
    this.connection = null;
    // Tell the other tabs the connection is gone, so their own close doesn't wait for it.
    if (this.isLeading) this.broadcastState();
    clearTimeout(this.idleTimer);
    clearTimeout(this.progressTimer);
    clearTimeout(this.wholeStateTimer);
    await this.writes.catch(() => {});
    // One last try to store what the local copy lacks.
    if (this.isLocalCopyBehind && this.store) await this.writeWholeState(this.store);
    // This tab's edits no leader reported counting (none leads, or the leader is closing too): store them
    // apart from the leader's count, which the leader's final save would otherwise overwrite.
    const unreportedOwnEdits = this.ownEditCount - this.ownEditsAppliedByLeader;
    if (!this.isLeading && unreportedOwnEdits > 0) {
      await this.store?.addUncountedEdits(unreportedOwnEdits).catch(() => {});
    }
    // Save before letting another tab lead, so it starts from these counts.
    if (this.isLeading) await this.saveProgress();
    this.isLeading = false;
    this.leadership.stop();
    this.store?.close();
    this.store = null;
    this.channel?.close();
    if (this.ownsAwareness) this.awareness.destroy();
    this.listeners.clear();
  }

  private get connectionState(): ConnectionState | null {
    if (this.isLeading) return this.connection?.currentState ?? null;
    if (this.leadership.isLeader) return null;
    return this.sharedState?.connection ?? null;
  }

  private async load(): Promise<void> {
    const { indexedDB } = this.platform;
    if (!indexedDB) {
      this.setLocalError({ code: "storage-unavailable", message: "IndexedDB is not available" });
      return;
    }
    try {
      this.store = await LocalStore.open(this.documentId, {
        indexedDB,
        databaseName: this.options.databaseName,
        encryptionKey: this.options.encryptionKey ?? null,
      });
      if (this.isDestroyed) return this.closeStore();
      const hadContent = this.doc.store.clients.size > 0;
      await this.loadFromStore();
      this.isLoadedFromStore = true;
      // Content the app put in the doc before attaching never passed through an update event.
      if (hadContent) this.persist(Y.encodeStateAsUpdate(this.doc));
      if (this.isCompactionDue) await this.compact();
    } catch (error) {
      this.closeStore();
      if (error instanceof LocalStoreError && error.code === "unreadable") {
        this.setLocalError({ code: "local-copy-unreadable", message: error.message });
      } else {
        this.setLocalError({ code: "storage-unavailable", message: "the local copy could not be opened" });
      }
    }
  }

  private async loadFromStore(): Promise<void> {
    if (!this.store) return;
    const { updates, progress, uncountedEdits, rateLimit } = await this.store.load();
    if (this.isDestroyed) return;
    this.rateLimit = rateLimit;
    this.recordCount = updates.length;
    this.progress = progress;
    this.unfoldedUncounted = uncountedEdits;
    if (updates.length > 0) Y.applyUpdate(this.doc, Y.mergeUpdates(updates), storeOrigin);
  }

  private onDocumentUpdate(update: Uint8Array, origin: unknown): void {
    if (this.isDestroyed || origin === storeOrigin) return;
    // Every tab stores every update it applies, so an edit survives as long as any tab that saw it does.
    // Copies are harmless: Yjs ignores what it already has and compaction merges them away.
    this.persist(update);
    if (origin === tabRelayOrigin) return;
    if (origin === serverOrigin) {
      this.channel?.post({ type: "update", update, isEdit: false });
      return;
    }
    // Tell the other tabs before this tab's own write, which can still fail or be cut short.
    if (origin !== tabEditOrigin) {
      this.ownEditCount += 1;
      this.channel?.post({ type: "update", update, isEdit: true, from: this.tabId, editNumber: this.ownEditCount });
    }
    if (this.leadership.isLeader && !this.isLeading) {
      this.editsWhileTakingOver += 1;
    } else if (this.isLeading) {
      this.progress.editCount = Math.min(Number.MAX_SAFE_INTEGER, this.progress.editCount + 1);
      this.connection?.sendUpdate(update);
      this.scheduleProgressSave();
      this.scheduleStateBroadcast();
    }
    this.emitChange();
  }

  private onAwarenessUpdate({ added, updated, removed }: AwarenessChange, origin: unknown): void {
    if (origin === serverOrigin || origin === tabEditOrigin) return;
    const changed = added.concat(updated, removed);
    if (changed.length === 0) return;
    const update = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed);
    this.channel?.post({ type: "awareness", update, isFromTab: true });
    if (this.leadership.isLeader) this.connection?.sendAwareness(update);
  }

  private onTabMessage(message: TabMessage): void {
    if (this.isDestroyed) return;
    switch (message.type) {
      case "update":
        applyRemoteUpdate(this.doc, message.update, message.isEdit ? tabEditOrigin : tabRelayOrigin);
        if (message.from !== undefined && message.editNumber !== undefined) this.noteAppliedEdit(message.from, message.editNumber);
        break;
      case "sync-request":
        this.channel?.post({
          type: "sync-reply",
          to: message.tabId,
          update: Y.encodeStateAsUpdate(this.doc, readStateVector(message.stateVector)),
          stateVector: Y.encodeStateVector(this.doc),
          // The update holds every edit this tab applied, so the new tab has applied them too.
          appliedEdits: this.appliedEditsReport(),
        });
        break;
      case "sync-reply":
        if (message.to !== this.tabId) break;
        applyRemoteUpdate(this.doc, message.update, tabEditOrigin);
        for (const [tabId, editNumber] of message.appliedEdits ?? []) this.noteAppliedEdit(tabId, editNumber);
        // What the replier lacks, which includes every edit of this tab so far.
        this.channel?.post({
          type: "update",
          update: Y.encodeStateAsUpdate(this.doc, readStateVector(message.stateVector)),
          isEdit: true,
          from: this.tabId,
          editNumber: this.ownEditCount,
        });
        break;
      case "awareness":
        // Checked first: a malformed or too deeply nested state throws here, before anything is applied.
        const clients = awarenessUpdateClients(message.update);
        if (message.isFromTab) {
          for (const id of clients) this.tabClients.add(id);
          if (this.leadership.isLeader) this.connection?.sendAwareness(message.update);
        }
        awarenessProtocol.applyAwarenessUpdate(this.awareness, message.update, tabEditOrigin);
        break;
      case "sync-state":
        if (this.leadership.isLeader) break;
        this.sharedState = message.state;
        this.ownEditsAppliedByLeader = message.state.appliedEdits.find(([tabId]) => tabId === this.tabId)?.[1] ?? 0;
        this.emitChange();
        this.wakeConfirmationWaiters();
        break;
      case "sync-state-request":
        if (this.isLeading) this.broadcastState();
        break;
      case "reconnect":
        if (this.isLeading) this.connection?.retry();
        break;
    }
  }

  private async onLeadershipChange(isLeader: boolean): Promise<void> {
    if (this.isDestroyed) return;
    if (!isLeader) {
      this.connection?.stop();
      this.connection = null;
      if (this.isLeading) void this.saveProgress();
      this.isLeading = false;
      this.emitChange();
      this.wakeConfirmationWaiters();
      return;
    }
    // Edits no leader has counted yet: this tab's own that no leader reported applying, and other tabs'
    // this tab applied beyond what the previous leader last reported. Counting one twice is the safe side.
    const reported = new Map(this.sharedState?.appliedEdits ?? []);
    let uncounted = Math.max(0, this.ownEditCount - this.ownEditsAppliedByLeader);
    for (const [tabId, editNumber] of this.appliedEditsByTab) uncounted += Math.max(0, editNumber - (reported.get(tabId) ?? 0));
    this.sharedState = null;
    this.editsWhileTakingOver = uncounted;
    // A tab may have written updates this one never heard about (it closed mid-broadcast); pick them up.
    if (this.isLoadedFromStore) {
      await this.writes.catch(() => {});
      try {
        await this.loadFromStore();
      } catch {
        // Already loaded once; keep the document as it is, but take the counts as stored now: the stale
        // ones would be saved over what other leaders stored since.
        try {
          const stored = await this.store?.readProgress();
          if (stored) {
            this.progress = stored.progress;
            this.unfoldedUncounted = stored.uncountedEdits;
            this.rateLimit = stored.rateLimit;
          }
        } catch {
          // Storage is failing altogether: count nothing as unfolded; the save will fold what is stored.
          this.unfoldedUncounted = 0;
        }
      }
    }
    if (this.isDestroyed || !this.leadership.isLeader) return;
    this.progress.editCount = Math.min(Number.MAX_SAFE_INTEGER, this.progress.editCount + this.editsWhileTakingOver);
    this.editsWhileTakingOver = 0;
    this.isLeading = true;
    const { url, token } = this.options;
    const { WebSocket } = this.platform;
    if (url && WebSocket) {
      this.connection = new ServerConnection({
        ...this.timing,
        url,
        token,
        documentId: this.documentId,
        doc: this.doc,
        awareness: this.awareness,
        WebSocket,
        serverOrigin,
        editCount: () => this.progress.editCount,
        localAwarenessClients: () => [this.awareness.clientID, ...this.tabClients],
        onConfirmed: (editCount) => this.onConfirmed(editCount),
        rateLimit: this.rateLimit,
        onRateLimited: (rateLimit) => this.onRateLimited(rateLimit),
        onState: () => this.onConnectionState(),
        onRemoteAwareness: (update) => this.channel?.post({ type: "awareness", update, isFromTab: false }),
      });
      if (this.platform.isOnline()) this.connection.start();
      else this.connection.pause(); // `online` resumes it
    }
    // Saving now folds in edits closing tabs recorded as uncounted.
    void this.saveProgress();
    this.broadcastState();
    this.emitChange();
    this.wakeConfirmationWaiters();
  }

  private onConnectionState(): void {
    this.scheduleStateBroadcast();
    this.emitChange();
    this.wakeConfirmationWaiters();
  }

  /**
   * Waits, at most `replyTimeoutMs`, until the edits counted when it is called are confirmed. Edits made
   * meanwhile (in this tab or others) are still counted and sent, but not waited for, so a tab that keeps
   * writing can't hold up a close.
   * - leading: until the server confirms the leader's count as it was at the start, or it is not connected;
   * - following: until the leader reports this tab's edits applied, then confirms its count as it was in that report.
   * Returns at once when offline, when no leader is heard, or when this tab has nothing to wait for.
   */
  private async waitForConfirmation(): Promise<void> {
    const isConnected = (state: ConnectionState | undefined) => state === "open" || state === "syncing";
    const leaderTarget = this.progress.editCount;
    const ownTarget = this.ownEditCount;
    let followerTarget: number | null = null;
    const isConfirmed = (): boolean => {
      if (this.isLeading) {
        // Read-only, nothing is sent, so nothing can be confirmed: don't wait.
        if (this.connection?.isReadOnly) return true;
        return !isConnected(this.connection?.currentState) || this.progress.confirmedCount >= leaderTarget;
      }
      // Taking over, or no leader heard: nobody can confirm; closing records this tab's edits as uncounted.
      if (this.leadership.isLeader) return true;
      const leader = this.sharedState;
      if (ownTarget === 0 || !leader || leader.isReadOnly || !isConnected(leader.connection)) return true;
      if (this.ownEditsAppliedByLeader < ownTarget) return false;
      followerTarget ??= leader.editCount;
      return leader.confirmedCount >= followerTarget;
    };
    if (isConfirmed()) return;
    if (this.isLeading) this.connection?.confirmNow();
    // `confirmNow` can confirm at once (the server's count already covers the edits), before a waiter exists to wake.
    if (isConfirmed()) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.confirmationWaiters.delete(wake);
        resolve();
      };
      const wake = () => {
        if (isConfirmed()) done();
      };
      const timer = setTimeout(done, this.timing.replyTimeoutMs);
      this.confirmationWaiters.add(wake);
    });
  }

  private wakeConfirmationWaiters(): void {
    for (const wake of this.confirmationWaiters) wake();
  }

  /** Every tab notes the last edit it applied from each tab, so whichever leads can report it. */
  private noteAppliedEdit(tabId: string, editNumber: number): void {
    if (tabId === this.tabId || editNumber <= (this.appliedEditsByTab.get(tabId) ?? 0)) return;
    this.appliedEditsByTab.delete(tabId);
    this.appliedEditsByTab.set(tabId, editNumber);
    // Keep the most recently heard tabs; a dropped tab over-reports its pending edits, never under-reports.
    // One slot is left for the leader's own entry in the report.
    if (this.appliedEditsByTab.size > maxReportedTabs - 1) {
      this.appliedEditsByTab.delete(this.appliedEditsByTab.keys().next().value!);
    }
    this.scheduleStateBroadcast();
  }

  /** The last edit this tab applied from each tab, its own included. */
  private appliedEditsReport(): [string, number][] {
    return [...this.appliedEditsByTab, [this.tabId, this.ownEditCount]];
  }

  /** Broadcasts the leader's state once per tick, however many changes happen in it. */
  private scheduleStateBroadcast(): void {
    if (!this.isLeading || !this.channel || this.isStateBroadcastQueued) return;
    this.isStateBroadcastQueued = true;
    queueMicrotask(() => {
      this.isStateBroadcastQueued = false;
      if (!this.isDestroyed) this.broadcastState();
    });
  }

  private onConfirmed(editCount: number): void {
    this.progress.confirmedCount = Math.max(this.progress.confirmedCount, editCount);
    if (this.progress.confirmedCount >= this.progress.editCount) this.progress.lastSyncedAt = Date.now();
    this.scheduleProgressSave();
    this.scheduleStateBroadcast();
    this.emitChange();
    this.wakeConfirmationWaiters();
  }

  private onRateLimited(rateLimit: RateLimit): void {
    this.rateLimit = rateLimit;
    const store = this.store;
    if (store) this.writes = this.writes.then(() => store.saveRateLimit(rateLimit)).catch(() => {});
  }

  private broadcastState(): void {
    if (!this.isLeading || !this.channel) return;
    this.channel.post({
      type: "sync-state",
      state: {
        connection: this.connection?.currentState ?? "closed",
        pendingChanges: this.pendingChanges,
        lastSyncedAt: this.lastSyncedAt,
        isReadOnly: this.connection?.isReadOnly ?? false,
        editCount: this.progress.editCount,
        confirmedCount: this.progress.confirmedCount,
        appliedEdits: this.appliedEditsReport(),
      },
    });
  }

  private persist(update: Uint8Array): void {
    this.writes = this.writes.then(() => this.write(update));
  }

  private async write(update: Uint8Array): Promise<void> {
    const store = this.store;
    if (!store) return;
    // Behind: one whole-state write, on a backoff, covers this update and every other one.
    if (this.isLocalCopyBehind) return this.scheduleWholeStateWrite();
    try {
      await store.append(update);
      this.recordCount += 1;
    } catch (error) {
      await this.recoverFromWriteFailure(store, error);
      return;
    }
    if (this.isCompactionDue) await this.compact();
    else this.scheduleIdleCompaction();
  }

  /** A write failed: compact everything (this update included) into one record, else keep it in memory and say so. */
  private async recoverFromWriteFailure(store: LocalStore, error: unknown): Promise<void> {
    if (error instanceof LocalStoreError && error.code === "cleared") return this.onLocalCopyCleared();
    // The store was closed under this write (cleared or destroyed): nothing to recover.
    if (this.store !== store) return;
    const isFull = error instanceof LocalStoreError && error.code === "storage-full";
    // Compacting everything (this update included) into one record often makes room.
    if (isFull && (await this.writeWholeState(store))) return;
    if (this.store !== store) return;
    this.isLocalCopyBehind = true;
    this.setLocalError(
      isFull
        ? { code: "storage-full", message: "the browser's storage is full; edits are kept in memory until there is room" }
        : { code: "storage-unavailable", message: "the local copy could not be written" },
    );
    this.scheduleWholeStateWrite();
  }

  /** Stores the whole document as one record. True when it worked. */
  private async writeWholeState(store: LocalStore): Promise<boolean> {
    try {
      await store.compact(Y.encodeStateAsUpdate(this.doc));
      this.recordCount = await store.recordCount();
    } catch (error) {
      if (error instanceof LocalStoreError && error.code === "cleared") this.onLocalCopyCleared();
      return false;
    }
    this.recordsAfterCompaction = this.recordCount;
    this.isLocalCopyBehind = false;
    this.wholeStateFailures = 0;
    this.clearStorageError();
    return true;
  }

  /** While behind, retries the whole-state write with backoff; at most one is ever pending. */
  private scheduleWholeStateWrite(): void {
    if (this.wholeStateTimer || this.isDestroyed) return;
    const delay = Math.min(30_000, 250 * 2 ** this.wholeStateFailures);
    this.wholeStateTimer = setTimeout(() => {
      this.wholeStateTimer = undefined;
      this.writes = this.writes.then(async () => {
        const store = this.store;
        if (!store || !this.isLocalCopyBehind || this.isDestroyed) return;
        if (await this.writeWholeState(store)) return;
        this.wholeStateFailures += 1;
        this.scheduleWholeStateWrite();
      });
    }, delay);
  }

  private async compact(): Promise<void> {
    if (!this.store) return;
    clearTimeout(this.idleTimer);
    try {
      await this.store.compact();
      this.recordCount = await this.store.recordCount();
      this.recordsAfterCompaction = this.recordCount;
    } catch (error) {
      if (error instanceof LocalStoreError && error.code === "cleared") this.onLocalCopyCleared();
      // Otherwise the records are untouched; the next compaction tries again.
    }
  }

  /** The local copy was deleted under this provider: stop writing, and say so. */
  private onLocalCopyCleared(): void {
    if (!this.store) return;
    this.closeStore();
    this.isLocalCopyBehind = false;
    clearTimeout(this.idleTimer);
    this.setLocalError({ code: "local-copy-cleared", message: "the local copy was cleared; edits are no longer kept on this device" });
  }

  private watchClears(): void {
    const { BroadcastChannel } = this.platform;
    if (!BroadcastChannel) return;
    const channel = new BroadcastChannel(clearChannelName(this.options.databaseName ?? defaultDatabaseName));
    channel.onmessage = (event: MessageEvent) => {
      const message = event.data as Record<string, unknown> | null;
      if (typeof message !== "object" || message === null) return;
      const isInScope = message.documentId === null || message.documentId === this.documentId;
      if (message.type === "cleared" && isInScope) this.onLocalCopyCleared();
      if (message.type === "pending-query" && isInScope && typeof message.id === "string") {
        channel.postMessage({
          type: "pending-reply",
          id: message.id,
          documentId: this.documentId,
          pendingChanges: this.pendingChanges,
        } satisfies ClearMessage);
      }
    };
    this.cleanups.push(() => channel.close());
  }

  private scheduleIdleCompaction(): void {
    clearTimeout(this.idleTimer);
    if (this.isDestroyed) return;
    if (this.recordCount <= Math.max(1, this.recordsAfterCompaction)) return;
    this.idleTimer = setTimeout(() => {
      this.writes = this.writes.then(() => this.compact());
    }, this.options.compactWhenIdleMs ?? 10_000);
  }

  /** `compactAfterUpdates` records were added since the last compaction (or since loading). */
  private get isCompactionDue(): boolean {
    return this.recordCount - this.recordsAfterCompaction >= this.compactAfterUpdates;
  }

  private get compactAfterUpdates(): number {
    return this.options.compactAfterUpdates ?? 200;
  }

  private scheduleProgressSave(): void {
    if (this.progressTimer) return;
    this.progressTimer = setTimeout(() => {
      this.progressTimer = undefined;
      void this.saveProgress();
    }, 50);
  }

  private async saveProgress(): Promise<void> {
    clearTimeout(this.progressTimer);
    this.progressTimer = undefined;
    const store = this.store;
    if (!store) return;
    this.writes = this.writes
      .then(async () => {
        // Taken when the save runs, not when it was queued: an earlier queued save may have folded
        // uncounted edits into the count since, and an older snapshot would store a count too low.
        const folded = await store.saveProgress({ ...this.progress });
        if (folded === 0) return;
        // No longer stored as uncounted, not counted here yet: still pending while their bytes are read.
        this.unfoldedUncounted = Math.max(this.unfoldedUncounted, folded);
        this.emitChange();
        // The tab that stored them may never have reached this one (it closed mid-broadcast, or ran another
        // build): count them only once their stored bytes are in `doc` and sent, so a confirmation covers them.
        if (!(await this.applyStoredEdits(store))) {
          // Unreadable now: leave them uncounted, so nothing claims them confirmed; a later save tries again.
          await store.addUncountedEdits(folded);
          return;
        }
        // Now part of the stored count; count them here instead, and have the server confirm them.
        // Capped as the store caps it: a count past a safe integer would be refused by every follower.
        this.progress.editCount = Math.min(Number.MAX_SAFE_INTEGER, this.progress.editCount + folded);
        this.unfoldedUncounted = Math.max(0, this.unfoldedUncounted - folded);
        if (!this.isLeading) return;
        this.connection?.scheduleConfirmation();
        this.scheduleStateBroadcast();
        this.emitChange();
      })
      .catch(() => {});
    await this.writes;
  }

  /**
   * Applies every stored update `doc` lacks, and sends what it adds to the server and the other tabs.
   * False when the stored updates can't be read.
   */
  private async applyStoredEdits(store: LocalStore): Promise<boolean> {
    let updates: Uint8Array[];
    try {
      updates = await store.loadUpdates();
    } catch {
      return false;
    }
    if (this.isDestroyed || updates.length === 0) return true;
    this.recordCount = updates.length;
    let added: Uint8Array | null = null;
    const capture = (update: Uint8Array, origin: unknown) => {
      if (origin === storeOrigin) added = update;
    };
    this.doc.on("update", capture);
    try {
      Y.applyUpdate(this.doc, Y.mergeUpdates(updates), storeOrigin);
    } finally {
      this.doc.off("update", capture);
    }
    if (added) {
      // Sent before the count grows, so the confirmation that covers these edits is asked for after them.
      this.connection?.sendUpdate(added);
      this.channel?.post({ type: "update", update: added, isEdit: false });
    }
    return true;
  }

  private watchNetwork(): void {
    const { network, page } = this.platform;
    if (network) {
      const online = () => this.connection?.resume();
      const offline = () => this.connection?.pause();
      network.addEventListener("online", online);
      network.addEventListener("offline", offline);
      this.cleanups.push(() => {
        network.removeEventListener("online", online);
        network.removeEventListener("offline", offline);
      });
    }
    if (page) {
      const visibility = () => {
        if (page.visibilityState !== "hidden" && this.platform.isOnline()) this.connection?.resume();
      };
      page.addEventListener("visibilitychange", visibility);
      this.cleanups.push(() => page.removeEventListener("visibilitychange", visibility));
    }
  }

  private setLocalError(error: SyncError): void {
    this.localError = error;
    this.emitChange();
  }

  private clearStorageError(): void {
    if (this.localError?.code !== "storage-full" && this.localError?.code !== "storage-unavailable") return;
    this.localError = null;
    this.emitChange();
  }

  private closeStore(): void {
    this.store?.close();
    this.store = null;
  }

  private emitChange(): void {
    for (const listener of this.listeners) listener();
  }
}

interface AwarenessChange {
  added: number[];
  updated: number[];
  removed: number[];
}
