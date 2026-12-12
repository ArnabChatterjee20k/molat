import type { ConnectionState } from "./connection.ts";

/** What the connection-owning tab tells the others about sync. */
export interface SharedSyncState {
  connection: ConnectionState;
  pendingChanges: number;
  lastSyncedAt: number | null;
}

/** Messages between tabs that have the same document open. */
export type TabMessage =
  /** A document update. `isEdit` is false for updates the leader relays from the server. */
  | { type: "update"; update: Uint8Array; isEdit: boolean }
  /** A tab that just opened asks the others for whatever its state vector lacks. */
  | { type: "sync-request"; tabId: string; stateVector: Uint8Array }
  /** The answer: what the requester lacks, and the replier's state vector so the requester can send back what it lacks. */
  | { type: "sync-reply"; to: string; update: Uint8Array; stateVector: Uint8Array }
  /** Presence. `isFromTab` is true for a tab's own state, false for presence relayed from the server. */
  | { type: "awareness"; update: Uint8Array; isFromTab: boolean }
  | { type: "sync-state"; state: SharedSyncState }
  | { type: "sync-state-request" }
  | { type: "leader-heartbeat"; tabId: string }
  | { type: "leader-query" }
  | { type: "leader-resign"; tabId: string };

/** A BroadcastChannel for one document, shared by its tabs. */
export class TabChannel {
  private readonly channel: BroadcastChannel;
  private readonly listeners = new Set<(message: TabMessage) => void>();

  constructor(Channel: typeof BroadcastChannel, name: string) {
    this.channel = new Channel(name);
    this.channel.onmessage = (event: MessageEvent) => {
      const message = event.data as TabMessage;
      if (typeof message !== "object" || message === null || typeof message.type !== "string") return;
      for (const listener of this.listeners) listener(message);
    };
  }

  post(message: TabMessage): void {
    try {
      this.channel.postMessage(message);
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
