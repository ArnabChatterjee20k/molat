/** The server's limits on documents, connections and actors, and the token bucket that enforces rates. */

/** A sustained rate and how much of it may be used at once. */
export interface Rate {
  /** Tokens added per second. */
  perSecond: number;
  /** Most tokens the bucket holds, and so the largest burst. */
  burst: number;
}

/** A token bucket: O(1) per check, no timers. Starts full. */
export class TokenBucket {
  private readonly rate: Rate;
  private readonly now: () => number;
  private tokens: number;
  private refilledAt: number;

  constructor(rate: Rate, now: () => number = () => performance.now()) {
    this.rate = rate;
    this.now = now;
    this.tokens = rate.burst;
    this.refilledAt = now();
  }

  /** Takes `cost` tokens if the bucket has them. Returns false, taking nothing, when it doesn't. */
  take(cost: number): boolean {
    this.refill();
    if (cost > this.tokens) return false;
    this.tokens -= cost;
    return true;
  }

  /** True when the bucket is back to its full burst, so forgetting it gives nobody extra tokens. */
  isFull(): boolean {
    this.refill();
    return this.tokens >= this.rate.burst;
  }

  private refill(): void {
    const now = this.now();
    if (now <= this.refilledAt) return;
    this.tokens = Math.min(this.rate.burst, this.tokens + ((now - this.refilledAt) / 1000) * this.rate.perSecond);
    this.refilledAt = now;
  }
}

/** Limits that leave normal editing alone: each is many times what a person or a well-behaved agent uses. */
export const defaultLimits = {
  /**
   * 8 MiB encoded: thousands of pages typed in order. Memory is what binds: a heavily edited document can use about
   * 45 times its encoded size in heap, so size this to about memory / (45 × documents open at once).
   */
  maxDocumentBytes: 8 * 1024 * 1024,
  /** Typing sends one or two messages per keystroke; 200 a second sustained, 2,000 at once. */
  messageRate: { perSecond: 200, burst: 2000 },
  /** 2 MiB a second sustained, 32 MiB at once (32 of the largest allowed messages). */
  byteRate: { perSecond: 2 * 1024 * 1024, burst: 32 * 1024 * 1024 },
  /** Tabs, devices and agent runs of one actor, across all documents. */
  maxConnectionsPerActor: 500,
  /**
   * Sync replies computed from the document (O(document) work) per actor, across its connections: 4 at once, then one
   * every 10 s. Only a client older than a room's recent updates needs one; past the budget it gets the room's cached
   * full state instead, which is correct, only larger.
   */
  syncRequestRate: { perSecond: 0.1, burst: 4 },
  /** The same per room, across actors: 8 at once, then one every 5 s. */
  roomSyncRequestRate: { perSecond: 0.2, burst: 8 },
  /** MCP calls per actor, across documents: an agent reads and edits in short bursts. */
  mcpRate: { perSecond: 20, burst: 100 },
  /** Documents kept for agents between calls: two of the largest, up to about 110 MiB of heap. */
  keptDocumentBytes: 16 * 1024 * 1024,
} as const;
