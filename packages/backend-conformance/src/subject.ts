// What an adapter hands the kit: a way to open its contracts as different clients, and optional hooks.
import type { DocumentStore, PresenceChannel, UpdateChannel } from "@molat/backend";
import type { Actor } from "@molat/engine";

/**
 * Who a client is, as far as the rules care:
 * - `editor`: may read and write;
 * - `reader`: may read only;
 * - `stranger`: may not access the document at all.
 */
export type Role = "editor" | "reader" | "stranger";

/** An adapter's UpdateChannel, opened as clients the kit asks for. */
export interface UpdateChannelSubject {
  /** A new client's channel to `documentId`. Every call is another client. Ids match `[A-Za-z0-9_-]{1,64}`. */
  open(documentId: string, role: Role): UpdateChannel | Promise<UpdateChannel>;
  /** Roles besides `editor` that `open` can make. Rules about the others are skipped. */
  readonly roles?: readonly Role[];
  /** The largest update the backend accepts, in bytes, if it has a limit. The channel must state it (or a lower one). */
  readonly maxUpdateBytes?: number;
  /**
   * Takes a backup of one document, as an operator would. Calling `restore` puts the document back as it was then,
   * following the restore procedure in docs/backend/update-channel.md (a new incarnation).
   */
  backup?(documentId: string): Promise<{ restore(): Promise<void> }>;
  /** Restarts the backend as a deploy or crash would. Stored data must survive; connections may drop. */
  restart?(): Promise<void>;
}

/** An adapter's PresenceChannel, opened as clients the kit asks for. */
export interface PresenceChannelSubject {
  /** A new client's channel to `documentId`, as `actor` (the backend's own check of who this is). */
  open(documentId: string, actor: Actor): PresenceChannel | Promise<PresenceChannel>;
  /** True when the backend sets each peer's actor from its own check, so peers are `isVerified`. */
  readonly isIdentityVerified: boolean;
  /** Ends a client the way a crash would: no leave, no more re-publishing. Needed for the stale-peer rule. */
  drop?(channel: PresenceChannel): void;
  /** Moves the clocks the channels and the backend use forward. Needed for the timing rules. */
  advanceTime?(ms: number): Promise<void>;
}

/** An adapter's DocumentStore, opened as clients the kit asks for. */
export interface DocumentStoreSubject {
  open(role: Role): DocumentStore | Promise<DocumentStore>;
  readonly roles?: readonly Role[];
  restart?(): Promise<void>;
}

/** What a rule gets besides its subject. */
export interface RuleContext {
  /** A document id no other rule uses. */
  documentId(): string;
  /** How long any one backend call may take before the rule fails it. */
  readonly timeoutMs: number;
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
  check(subject: Subject, context: RuleContext): Promise<void>;
}

export function canOpen(subject: { readonly roles?: readonly Role[] }, role: Role): boolean {
  return role === "editor" || (subject.roles?.includes(role) ?? false);
}
