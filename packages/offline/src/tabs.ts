import { maxMessageBytes, type ConnectionState } from "./connection.ts";

/** What the connection-owning tab tells the others about sync. */
export interface SharedSyncState {
  connection: ConnectionState;
  pendingChanges: number;
  lastSyncedAt: number | null;
  /** The server lowered this user's role: the leader stays connected read-only and sends no edits. */
  isReadOnly: boolean;
  /** The leader's running edit count and how far the server has confirmed it. */
  editCount: number;
  confirmedCount: number;
  /** For each tab, the number of its last edit the leader has applied: `[tabId, editNumber]`. */
  appliedEdits: [string, number][];
}

/** Tabs the leader reports applied edits for; older entries are dropped (their tabs then over-report, never under-report). */
export const maxReportedTabs = 256;

/** Messages between tabs that have the same document open. */
export type TabMessage =
  /**
   * A document update. `isEdit` is false for updates the leader relays from the server.
   * A tab's own edits carry its id and a number that grows by one per edit, so it knows which ones the leader has.
   */
  | { type: "update"; update: Uint8Array; isEdit: boolean; from?: string; editNumber?: number }
  /** A tab that just opened asks the others for whatever its state vector lacks. */
  | { type: "sync-request"; tabId: string; stateVector: Uint8Array }
  /** The answer: what the requester lacks, and the replier's state vector so the requester can send back what it lacks. */
  | { type: "sync-reply"; to: string; update: Uint8Array; stateVector: Uint8Array; appliedEdits?: [string, number][] }
  /** Presence. `isFromTab` is true for a tab's own state, false for presence relayed from the server. */
  | { type: "awareness"; update: Uint8Array; isFromTab: boolean }
  | { type: "sync-state"; state: SharedSyncState }
  | { type: "sync-state-request" }
  | { type: "leader-heartbeat"; tabId: string }
  | { type: "leader-query" }
  | { type: "leader-resign"; tabId: string }
  /** Any tab asks the tab that owns the connection to `retry()` it (see `OfflineProvider.reconnect`). */
  | { type: "reconnect" };

const connectionStates: ReadonlySet<string> = new Set<ConnectionState>([
  "idle", "connecting", "syncing", "open", "waiting", "paused", "refused", "unauthorized", "invalid-token", "too-large",
  "closed",
]);

/**
 * The version of the messages between tabs. Just after a deploy, tabs of two builds share one leader, and a
 * message a tab drops can be an edit the leader never sends. So a version may only add message types, fields
 * or values, never change what an existing one means; bump it with each addition, and teach
 * `readTabMessage` to fill in what older versions leave out.
 * - 0 (no `version` field): before `isReadOnly` and the `unauthorized` state.
 * - 1: `sync-state` carries `isReadOnly`.
 * - 2: the `invalid-token` connection state.
 * - 3: the `too-large` connection state and the `reconnect` message.
 */
export const tabMessageVersion = 3;

/**
 * A message from a tab of any build, as this build reads it: older versions get the fields they lack, and
 * newer ones are read as far as this build knows their shape. Null for anything it can't read.
 */
export function readTabMessage(data: unknown): TabMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as Record<string, unknown>;
  const version = message.version ?? 0;
  if (typeof version !== "number") return null;
  if (version < 1 && message.type === "sync-state") {
    const state = message.state;
    // Version 0 had no read-only connections.
    if (typeof state === "object" && state !== null && !("isReadOnly" in state)) {
      data = { ...message, state: { ...state, isReadOnly: false } };
    }
  }
  return isTabMessage(data) ? data : null;
}

function isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.byteLength <= maxMessageBytes;
}

function isTabId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64;
}

function isAppliedEdits(value: unknown): value is [string, number][] {
  return (
    Array.isArray(value) &&
    value.length <= maxReportedTabs &&
    value.every((entry: unknown) => Array.isArray(entry) && entry.length === 2 && isTabId(entry[0]) && isCount(entry[1]))
  );
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Messages come from any script on the origin, so each field is checked before use. */
export function isTabMessage(value: unknown): value is TabMessage {
  if (typeof value !== "object" || value === null) return false;
  const message = value as Record<string, unknown>;
  switch (message.type) {
    case "update":
      return (
        isBytes(message.update) &&
        typeof message.isEdit === "boolean" &&
        (message.from === undefined || isTabId(message.from)) &&
        (message.editNumber === undefined || isCount(message.editNumber))
      );
    case "sync-request":
      return typeof message.tabId === "string" && isBytes(message.stateVector);
    case "sync-reply":
      return (
        typeof message.to === "string" &&
        isBytes(message.update) &&
        isBytes(message.stateVector) &&
        (message.appliedEdits === undefined || isAppliedEdits(message.appliedEdits))
      );
    case "awareness":
      return isBytes(message.update) && typeof message.isFromTab === "boolean";
    case "sync-state": {
      const state = message.state as Record<string, unknown> | null;
      if (typeof state !== "object" || state === null) return false;
      return (
        typeof state.connection === "string" &&
        connectionStates.has(state.connection) &&
        isCount(state.pendingChanges) &&
        typeof state.isReadOnly === "boolean" &&
        isCount(state.editCount) &&
        isCount(state.confirmedCount) &&
        (state.lastSyncedAt === null || isCount(state.lastSyncedAt)) &&
        isAppliedEdits(state.appliedEdits)
      );
    }
    case "sync-state-request":
    case "leader-query":
    case "reconnect":
      return true;
    case "leader-heartbeat":
    case "leader-resign":
      return typeof message.tabId === "string";
    default:
      return false;
  }
}

/** A BroadcastChannel for one document, shared by its tabs. */
export class TabChannel {
  private readonly channel: BroadcastChannel;
  private readonly listeners = new Set<(message: TabMessage) => void>();

  constructor(Channel: typeof BroadcastChannel, name: string) {
    this.channel = new Channel(name);
    this.channel.onmessage = (event: MessageEvent) => {
      const message = readTabMessage(event.data);
      if (!message) return;
      for (const listener of this.listeners) {
        try {
          listener(message);
        } catch {
          // Well-formed but unusable (e.g. bytes that aren't a Yjs update): ignore it, keep the channel alive.
        }
      }
    };
  }

  post(message: TabMessage): void {
    try {
      this.channel.postMessage({ ...message, version: tabMessageVersion });
    } catch {
      // A closed channel: this tab is going away.
    }
  }

  listen(listener: (message: TabMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.listeners.clear();
    this.channel.close();
  }
}

export interface LeadershipOptions {
  /** Same for every tab of the document. */
  name: string;
  tabId: string;
  locks: LockManager | null;
  channel: TabChannel | null;
  /** Without Web Locks, a leader that misses heartbeats for this long is replaced. */
  leaseMs: number;
  onChange(isLeader: boolean): void;
}

/**
 * Elects the one tab per document that owns the server connection.
 * Web Locks when available; otherwise heartbeats over the channel (lowest tab id wins a tie);
 * with neither, every tab leads its own connection.
 */
export class Leadership {
  private readonly options: LeadershipOptions;
  private isLeaderNow = false;
  private isStopped = false;
  private release: (() => void) | undefined;
  private readonly abort = new AbortController();
  private stopListening: (() => void) | undefined;
  private leaseTimer: ReturnType<typeof setTimeout> | undefined;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: LeadershipOptions) {
    this.options = options;
  }

  get isLeader(): boolean {
    return this.isLeaderNow;
  }

  start(): void {
    const { locks, channel } = this.options;
    // Without a channel a follower's edits couldn't reach the leader, so every tab leads.
    if (!channel) this.become(true);
    else if (locks) this.startWithLocks(locks, channel);
    else this.startWithLease(channel);
  }

  stop(): void {
    if (this.isStopped) return;
    this.isStopped = true;
    this.abort.abort();
    this.release?.();
    clearTimeout(this.leaseTimer);
    clearInterval(this.heartbeatTimer);
    this.stopListening?.();
    if (this.isLeaderNow && !this.options.locks) this.options.channel?.post({ type: "leader-resign", tabId: this.options.tabId });
    this.isLeaderNow = false;
  }

  private startWithLocks(locks: LockManager, channel: TabChannel): void {
    locks
      .request(this.options.name, { signal: this.abort.signal }, () => {
        if (this.isStopped) return;
        this.become(true);
        return new Promise<void>((resolve) => (this.release = resolve));
      })
      .catch(() => {
        // Aborted because this tab stopped waiting, or locks are refused here (an opaque origin): elect over the channel.
        if (!this.isStopped && !this.isLeaderNow) this.startWithLease(channel);
      });
  }

  private startWithLease(channel: TabChannel): void {
    const { tabId, leaseMs } = this.options;
    const heartbeatMs = Math.max(1, Math.floor(leaseMs / 3));
    const claim = () => {
      if (this.isStopped || this.isLeaderNow) return;
      this.become(true);
      channel.post({ type: "leader-heartbeat", tabId });
      this.heartbeatTimer = setInterval(() => channel.post({ type: "leader-heartbeat", tabId }), heartbeatMs);
    };
    const waitFor = (ms: number) => {
      clearTimeout(this.leaseTimer);
      this.leaseTimer = setTimeout(claim, ms);
    };
    this.stopListening = channel.listen((message) => {
      if (this.isStopped) return;
      if (message.type === "leader-query" && this.isLeaderNow) {
        channel.post({ type: "leader-heartbeat", tabId });
      } else if (message.type === "leader-heartbeat") {
        if (this.isLeaderNow) {
          if (message.tabId >= tabId) return;
          // Two leaders: the lower id keeps it.
          clearInterval(this.heartbeatTimer);
          this.become(false);
        }
        waitFor(leaseMs);
      } else if (message.type === "leader-resign" && !this.isLeaderNow) {
        waitFor(Math.random() * heartbeatMs);
      }
    });
    channel.post({ type: "leader-query" });
    waitFor(heartbeatMs);
  }

  private become(isLeader: boolean): void {
    if (this.isLeaderNow === isLeader) return;
    this.isLeaderNow = isLeader;
    this.options.onChange(isLeader);
  }
}
