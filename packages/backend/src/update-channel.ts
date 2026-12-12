import type { BackendError } from "./error.ts";

/** Stops a subscription. Safe to call twice. */
export type Unsubscribe = () => void;

/**
 * Where a channel stands:
 * - `connecting`: opening, or reconnecting after a drop.
 * - `online`: connected; `send` and live updates work.
 * - `offline`: not connected. `error` says why when it wasn't a plain network drop; the editor follows
 *   `recoveryFor(error.kind)`. The channel reconnects by itself for `offline` and `unavailable` errors.
 * - `closed`: `close()` was called. Final.
 */
export interface ChannelStatus {
  readonly state: "connecting" | "online" | "offline" | "closed";
  /** True when this identity may read the document but not change it. `send` would reject with `forbidden`. */
  readonly isReadOnly?: boolean;
  readonly error?: BackendError;
}

/** Stored updates a cursor didn't cover, and a new cursor that covers them. */
export interface UpdatesSince {
  readonly updates: readonly Uint8Array[];
  readonly cursor: string;
}

/**
 * Realtime collaboration for one document, as opaque updates. The client merges them (a CRDT), so the backend only
 * stores and relays bytes and runs no CRDT code. Any storage plus any pub/sub can implement it; updates may travel as
 * base64 in JSON.
 *
 * Rules:
 * - **Delivery is at least once, in any order.** Duplicates are fine: applying an update twice, or updates out of
 *   order, gives the same document. There is no idempotency key; a backend that wants to drop duplicate rows can
 *   compare the bytes or a hash of them.
 * - **Echo is optional.** A client may or may not receive its own updates back.
 * - **Saved.** When `send` resolves, the update is durably stored: every later `loadSince(c)` returns it (or a
 *   compaction that includes it) unless `c` already covers it, and it survives a restart of the backend.
 *   Resolving before the update is durable (for example, once it is only in memory) breaks this rule.
 * - **A rejected `send`** may or may not have been stored. The editor sends it again later; that is safe.
 * - **Catch-up.** On every (re)connect the editor subscribes first, then calls `loadSince(lastCursor)`, so nothing
 *   falls into the gap between the two. A cursor is opaque, made only by the backend, stands for the stored updates it
 *   covers, and never moves backwards. `loadSince(null)` returns everything.
 * - **A cursor never covers an update its holder doesn't have** (received, or sent itself). Beware sequence numbers that commit out of order:
 *   a cursor "up to 11" handed out before 10 commits would skip 10 for good.
 * - **Synced.** The editor shows "synced" when the channel is online, every local update's `send` has resolved,
 *   and `loadSince` has caught up since the last connect.
 * - **Compaction** (optional): the editor sends one update that merges everything up to `upTo`. The backend
 *   replaces the updates covered by `upTo` with it in one atomic step and keeps every update `upTo` doesn't cover.
 *   Cursors from before `upTo` stay valid; `loadSince` with one may return the merged update.
 * - **Errors** reject `send`/`loadSince` with a `BackendError`, and show in `status`: `unauthorized`, `forbidden`
 *   (read-only), `too-large` (an update or the document is over a limit), `rate-limited`, `unavailable`,
 *   `offline`, `invalid`.
 * - **Every promise settles.** The editor also gives each call its own timeout (`defaultTimeoutMs`) and treats a
 *   timeout as `offline`.
 */
export interface UpdateChannel {
  readonly status: ChannelStatus;
  /** Calls `listener` on every status change. */
  onStatus(listener: (status: ChannelStatus) => void): Unsubscribe;
  /** Stores `update` and relays it to the document's other clients. Resolves once it is saved (see the rules). */
  send(update: Uint8Array): Promise<void>;
  /**
   * Updates from other clients as they arrive. When the backend passes `cursor`, `loadSince(cursor)` must return
   * every stored update not yet delivered here; a backend that can't promise that leaves it out.
   */
  subscribe(listener: (updates: readonly Uint8Array[], cursor?: string) => void): Unsubscribe;
  /** Every stored update `cursor` doesn't cover (all of them for null), possibly with some it does, and a new cursor. */
  loadSince(cursor: string | null): Promise<UpdatesSince>;
  /** Optional. Replaces every update covered by `upTo` with `merged`, atomically. */
  compact?(merged: Uint8Array, upTo: string): Promise<void>;
  /** Stops the channel and its subscriptions. Pending `send`s reject with `offline`. */
  close(): void;
}

/** How long the editor waits for any backend call before treating it as `offline`. */
export const defaultTimeoutMs = 10_000;
