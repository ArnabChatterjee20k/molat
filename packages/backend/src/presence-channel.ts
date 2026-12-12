import type { Actor, JsonValue } from "@molat/engine";
import type { Unsubscribe } from "./update-channel.ts";

/** One participant's published state: plain JSON (selection, cursor, colour, whatever the editor shares). */
export type PresenceState = { readonly [key: string]: JsonValue };

/** Another participant in the document. */
export interface PresencePeer {
  /** One per connection or tab, unique in the document while it is present. Not an actor id. */
  readonly peerId: string;
  readonly actor: Actor;
  /**
   * True only when the backend set `actor`, `displayName` and `color` from its own check of the credentials. False
   * when they are what the peer said about itself (for example between tabs over BroadcastChannel); the editor
   * marks such a peer as unverified.
   */
  readonly isVerified: boolean;
  /**
   * The name to show, from the backend's own record of this actor. For a verified peer the editor shows only this
   * (or `actor.id`), never a name from `state`; for an unverified one it may show a name from `state`, marked.
   */
  readonly displayName?: string;
  /** Cursor colour from the backend's own record, if it keeps one. */
  readonly color?: string;
  readonly state: PresenceState;
  /** When the backend (or this client) last heard from the peer, epoch milliseconds. */
  readonly updatedAt: number;
}

/**
 * Who else is in the document and where their cursor is. No Yjs awareness required: any broadcast with a
 * timeout fits (Appwrite or Supabase Realtime, a WebSocket, BroadcastChannel, polling).
 *
 * Rules:
 * - **Latest wins.** Each peer has one state; a newer `publish` replaces the older one. `publish` may be coalesced,
 *   so only the latest state is guaranteed to arrive.
 * - **Identity.** The channel publishes as `Backend.identity`. A backend that checks credentials MUST set `actor`,
 *   and `displayName` when it has one, from its own check, never from what the client sent, and mark the peer
 *   `isVerified`. Everything in `state` is unverified, including any name or actor in it.
 * - **Leaving.** `publish(null)` and `close()` remove this peer for everyone promptly. A peer that disappears without
 *   leaving is dropped after `presenceTiming.staleAfterMs` of silence; while present, the channel re-publishes at
 *   least every `presenceTiming.republishMs`.
 * - **The local peer** is never in the list `subscribe` reports.
 * - **Size.** A state is at most `maxPresenceStateBytes` of JSON. `publish` rejects a larger one with `too-large`,
 *   and the editor sends less (the cursor without the selection detail). Peers' states are untrusted input; the
 *   editor validates every field it reads.
 * - **Read access is enough** to publish presence.
 */
export interface PresenceChannel {
  /**
   * Shares this participant's state, or leaves with null. Resolves once handed to the backend (not when others see
   * it); rejects with a `BackendError`, such as `too-large` for a state over `maxPresenceStateBytes`.
   */
  publish(state: PresenceState | null): Promise<void>;
  /** Calls `listener` with the full list of other peers whenever it changes. */
  subscribe(listener: (peers: readonly PresencePeer[]) => void): Unsubscribe;
  /** Leaves and stops. */
  close(): void;
}

export const presenceTiming = {
  /** A present peer publishes at least this often, even with nothing new. */
  republishMs: 15_000,
  /** A peer not heard from for this long is dropped. */
  staleAfterMs: 30_000,
} as const;

/** Largest presence state, as UTF-8 JSON. */
export const maxPresenceStateBytes = 4096;
