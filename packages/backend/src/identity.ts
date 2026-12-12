import type { Actor } from "@molat/engine";

/**
 * Who the local user or agent is. The host app supplies it; Molat never owns sign-in in this mode.
 *
 * - `actor` is what the editor records on changes (per-actor undo, provenance) and shows in presence.
 * - A backend that checks identity itself (from `token()` or its own session) is the authority on who
 *   someone is: it sets presence identity from its own check and marks it `isVerified`. `actor` is then
 *   only what this client believes about itself.
 */
export interface Identity {
  readonly actor: Actor;
  /** Shown next to the cursor. Defaults to `actor.id`. */
  readonly name?: string;
  /** CSS colour for the cursor. Defaults to one picked from `actor.id`. */
  readonly color?: string;
  /**
   * A credential for the backend. Adapters call it before every connection attempt, and once more after an
   * `unauthorized` error, so it can return a fresh one. Adapters never log it or put it in a URL they log.
   */
  token?(): Promise<string>;
}
