import type { BackendError } from "./error.ts";

/** Stops a subscription. Safe to call twice. */
export type Unsubscribe = () => void;

/** Limits the editor checks before an edit enters the document, so the backend never has to refuse one. */
export interface ChannelLimits {
  /** Largest update `send` accepts, in bytes. The editor refuses a bigger edit (a huge paste) with a message. */
  readonly maxUpdateBytes?: number;
}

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
  /** Limits learned on connecting; they replace `UpdateChannel.limits` when present. */
  readonly limits?: ChannelLimits;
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
 * base64 in JSON. docs/backend/update-channel.md has the same rules with examples.
 *
 * Rules:
 * - **Delivery is at least once, in any order.** Duplicates are fine: applying an update twice, or updates out of
 *   order, gives the same document. There is no idempotency key; a backend that wants to drop duplicate rows can
 *   compare the bytes or a hash of them.
 * - **Echo is optional.** A client may or may not receive its own updates back.
 * - **Saved.** When `send` resolves, the update is durably stored: every later `loadSince(c)` returns it (or a
 *   compaction that includes it) unless `c` already covers it, and it survives a restart of the backend.
 *   Resolving before the update is durable (for example, once it is only in memory) breaks this rule.
 * - **A rejected `send`** may or may not have been stored. The editor sends it again later, except after `too-large`.
 * - **Too large.** The editor refuses an edit over `limits.maxUpdateBytes` before it enters the document. If `send`
 *   still rejects with `too-large`, the editor never re-sends it: it stops sending, keeps its local copy and offers
 *   to reload (dropping unsent local edits only if the user agrees), because later edits depend on the refused one.
 * - **Cursors come only from `loadSince`.** Live updates carry none. On every (re)connect the editor subscribes first,
 *   then calls `loadSince(lastCursor)`; it also calls it periodically and when idle, to move its cursor forward.
 * - **A cursor covers a set of stored updates** and never one its holder doesn't have: the cursor `loadSince`
 *   returns covers only updates it returned or that `c` already covered. Beware sequence numbers that commit out of
 *   order: a cursor "up to 11" handed out before 10 commits would skip 10 for good.
 * - **Cursors are checked.** A cursor names the document's incarnation (it changes when the document is restored or
 *   deleted and created again). `loadSince` rejects a cursor it didn't issue for this incarnation with `invalid`, and
 *   the editor then loads from `null`.
 * - **Synced.** The editor shows "synced" when the channel is online, every local update's `send` has resolved,
 *   and `loadSince` has caught up since the last connect.
 * - **Compaction** (optional; a backend that can decode Yjs should compact on its own side instead). The editor
 *   builds `merged` from one `loadSince(null)` whose returned cursor is `upTo`, plus nothing else. The backend
 *   requires edit access (`forbidden` otherwise), and checks that `upTo` is a cursor it issued for this incarnation
 *   and not beyond its current position (`invalid` otherwise). It then replaces the updates `upTo` covers with
 *   `merged` in one atomic step, keeps every update `upTo` doesn't cover, and should keep the replaced updates for
 *   `replacedUpdateRetentionMs` so a bad compaction can be undone. Older cursors stay valid.
 * - **Errors** reject `send`/`loadSince`/`compact` with a `BackendError`, and show in `status`: `unauthorized`,
 *   `forbidden` (read-only), `too-large`, `rate-limited`, `unavailable`, `offline`, `invalid`.
 * - **Every promise settles.** The editor also gives each call its own timeout (`defaultTimeoutMs`) and treats a
 *   timeout as `offline`.
 */
export interface UpdateChannel {
  readonly status: ChannelStatus;
  /** Limits known before connecting. `status.limits` replaces them once connected, when present. */
  readonly limits?: ChannelLimits;
  /** Calls `listener` on every status change. */
  onStatus(listener: (status: ChannelStatus) => void): Unsubscribe;
  /** Stores `update` and relays it to the document's other clients. Resolves once it is saved (see the rules). */
  send(update: Uint8Array): Promise<void>;
  /** Updates from other clients as they arrive. They carry no cursor: only `loadSince` moves the cursor. */
  subscribe(listener: (updates: readonly Uint8Array[]) => void): Unsubscribe;
  /**
   * Every stored update `cursor` doesn't cover (all of them for null), possibly with some it does, and a new cursor.
   * Rejects with `invalid` for a cursor this backend didn't issue for this document's current incarnation.
   */
  loadSince(cursor: string | null): Promise<UpdatesSince>;
  /** Optional. Replaces every update covered by `upTo` with `merged`, atomically, under the checks in the rules. */
  compact?(merged: Uint8Array, upTo: string): Promise<void>;
  /** Stops the channel and its subscriptions. Pending `send`s reject with `offline`. */
  close(): void;
}

/** How long the editor waits for any backend call before treating it as `offline`. */
export const defaultTimeoutMs = 10_000;

/** How long a backend should keep updates a compaction replaced, so a bad compaction can be undone: 7 days. */
export const replacedUpdateRetentionMs = 7 * 24 * 60 * 60 * 1000;
