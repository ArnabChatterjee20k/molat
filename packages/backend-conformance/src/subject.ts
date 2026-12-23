// What an adapter hands the kit: a way to open its contracts as different clients, and optional hooks.
import type { AssetStore, CommentStore, DocumentStore, PresenceChannel, SuggestionDetailsStore, UpdateChannel } from "@molat/backend";
import type { Actor } from "@molat/engine";

/**
 * Who a client is, as far as the rules care (docs/backend/errors.md):
 * - `editor`: signed in, may read and write;
 * - `reader`: signed in, may read only;
 * - `outsider`: signed in with valid credentials, but no access to the document. Expects `forbidden` (or
 *   `not-found`, for a backend that doesn't reveal whether a document exists; its `DocumentStore.load` may return null instead);
 * - `signed-out`: no credentials, or invalid or expired ones. Expects `unauthorized`.
 */
export type Role = "editor" | "reader" | "outsider" | "signed-out";

/** The settle window when a subject names none: how long a "this must not happen" check watches. */
export const defaultSettleMs = 150;

interface Settling {
  /**
   * How long a check that something does NOT happen (an older state replacing a newer one, an oversize state being
   * relayed, a channel going offline) watches before it passes. Default `defaultSettleMs`; raise it for a backend
   * over a real network, to about its slowest relay time (1000 ms for a hosted backend is reasonable).
   */
  readonly settleMs?: number;
}

/** An adapter's UpdateChannel, opened as clients the kit asks for. */
export interface UpdateChannelSubject extends Settling {
  /** A new client's channel to `documentId`. Every call is another client. Ids match `[A-Za-z0-9_-]{1,64}`. */
  open(documentId: string, role: Role): UpdateChannel | Promise<UpdateChannel>;
  /** Roles besides `editor` that `open` can make. Rules about the others are skipped. */
  readonly roles?: readonly Role[];
  /** The largest update the backend accepts, in bytes, if it has a limit. The channel must state it (or a lower one). */
  readonly maxUpdateBytes?: number;
  /**
   * Given a cursor `loadSince` just returned, a cursor of the same document and incarnation that is beyond the
   * backend's current position (as after a failover to a replica that is behind). Only an adapter whose cursors the
   * test can build provides it; the kit can't make one from an opaque cursor.
   */
  cursorBeyond?(cursor: string): string;
  /**
   * Takes a backup of one document, as an operator would. Calling `restore` puts the document back as it was then,
   * following the restore procedure in docs/backend/update-channel.md (a new incarnation).
   */
  backup?(documentId: string): Promise<{ restore(): Promise<void> }>;
  /**
   * Crashes the backend and starts it again: a SIGKILL or a container kill, with no shutdown hooks, so anything held
   * in memory and not yet durably written is lost. Stored data must survive; connections may drop. A graceful
   * restart (one that flushes first) proves nothing about "saved", so don't pass one here.
   */
  restart?(): Promise<void>;
}

/** An adapter's PresenceChannel, opened as clients the kit asks for. */
export interface PresenceChannelSubject extends Settling {
  /**
   * A new client's channel to `documentId`, as `actor` (the backend's own check of who this is). `role` is `editor`
   * unless a rule asks for a `reader`, which must be able to publish too.
   */
  open(documentId: string, actor: Actor, role?: "editor" | "reader"): PresenceChannel | Promise<PresenceChannel>;
  /** Roles besides `editor` that `open` can make. */
  readonly roles?: readonly ("editor" | "reader")[];
  /** True when the backend sets each peer's actor from its own check, so peers are `isVerified`. */
  readonly isIdentityVerified: boolean;
  /**
   * The display name the backend's own records give `actor`, for a backend that keeps names. A verified peer must
   * carry exactly this `displayName`.
   */
  displayNameOf?(actor: Actor): string;
  /** Ends a client the way a crash would: no leave, no more re-publishing. Needed for the stale-peer rule. */
  drop?(channel: PresenceChannel): void;
  /** Moves the clocks the channels and the backend use forward. Needed for the timing rules. */
  advanceTime?(ms: number): Promise<void>;
}

/** An adapter's DocumentStore, opened as clients the kit asks for. */
export interface DocumentStoreSubject extends Settling {
  open(role: Role): DocumentStore | Promise<DocumentStore>;
  readonly roles?: readonly Role[];
  /** Crashes the backend and starts it again, as `UpdateChannelSubject.restart` describes. */
  restart?(): Promise<void>;
}

/** An adapter's CommentStore, opened as clients the kit asks for. Experimental, like the store. */
export interface CommentStoreSubject extends Settling {
  open(role: Role): CommentStore | Promise<CommentStore>;
  readonly roles?: readonly Role[];
}

/** An adapter's SuggestionDetailsStore, opened as clients the kit asks for. Experimental, like the store. */
export interface SuggestionDetailsStoreSubject extends Settling {
  open(role: Role): SuggestionDetailsStore | Promise<SuggestionDetailsStore>;
  readonly roles?: readonly Role[];
}

/** An adapter's AssetStore, opened as clients the kit asks for. */
export interface AssetStoreSubject extends Settling {
  open(role: Role): AssetStore | Promise<AssetStore>;
  readonly roles?: readonly Role[];
  /** The bytes at an address `upload` returned, as anyone who can read the document gets them; null when there is no file (HTTP 404). */
  read(url: string): Promise<Uint8Array | null>;
  /** A small file the backend accepts, the same bytes on every call. Default: a few bytes of plain text. */
  file?(): Blob;
}

/** What a rule gets besides its subject. */
export interface RuleContext {
  /** A document id no other rule uses. */
  documentId(): string;
  /** How long any one backend call may take before the rule fails it. */
  readonly timeoutMs: number;
  /** How long a check that something does not happen watches. */
  readonly settleMs: number;
  /** Seeded, so a failing run can be repeated with the same seed. */
  readonly random: () => number;
}

/** One rule from the docs, as a check. `check` throws a ConformanceFailure when the subject breaks it. */
export interface Rule<Subject> {
  readonly id: string;
  /** The rule in one sentence, as the test name. */
  readonly title: string;
  /** False when the subject lacks what the rule needs (a hook, a role); the rule is then skipped. */
  appliesTo?(subject: Subject): boolean;
  /** Throws `RuleSkipped` (via `skipRule`) when what it needs turns out to be missing only once opened. */
  check(subject: Subject, context: RuleContext): Promise<void>;
}

export function canOpen(subject: { readonly roles?: readonly string[] }, role: string): boolean {
  return role === "editor" || (subject.roles?.includes(role) ?? false);
}
