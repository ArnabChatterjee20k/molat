// The one error type the editor reads from a backend. Adapters translate their own errors into it.

/**
 * What went wrong, as the editor needs to know it. Each kind has one recovery (see `recoveryFor`):
 * - `offline`: the backend can't be reached right now.
 * - `unauthorized`: the credentials are missing, expired or revoked.
 * - `forbidden`: the credentials are fine but may not do this (for example, editing with read access).
 * - `not-found`: the document (or thread, or asset) doesn't exist.
 * - `conflict`: a save was based on a version that is no longer current.
 * - `too-large`: the change or file is over a size limit. Retrying won't help.
 * - `rate-limited`: too much, too fast. Retrying after a pause will.
 * - `unavailable`: the backend is up but can't serve this now (restarting, overloaded, storage down).
 * - `invalid`: the backend refused what the adapter sent as malformed, including a cursor it didn't issue for the
 *   document's current incarnation (the editor then loads from null). Otherwise a bug in the adapter or the backend.
 */
export type BackendErrorKind =
  | "offline"
  | "unauthorized"
  | "forbidden"
  | "not-found"
  | "conflict"
  | "too-large"
  | "rate-limited"
  | "unavailable"
  | "invalid";

export const backendErrorKinds: readonly BackendErrorKind[] = [
  "offline",
  "unauthorized",
  "forbidden",
  "not-found",
  "conflict",
  "too-large",
  "rate-limited",
  "unavailable",
  "invalid",
];

/**
 * What the editor does after an error of each kind:
 * - `reconnect`: try again with jittered, growing backoff (offline, unavailable).
 * - `back-off`: try again after at least `retryAfterMs`, then with growing backoff (rate-limited).
 * - `refresh-token`: call `Identity.token()` and retry once; a second `unauthorized` stops.
 * - `read-only`: show the document as read-only and keep what wasn't sent, trying it again now and then (forbidden).
 * - `merge`: load the current version and merge with the host's hook; without one, keep the local version as a draft
 *   and let the user choose, never overwriting silently (conflict).
 * - `stop`: stop and tell the user; retrying won't help (too-large, not-found). A too-large update is never re-sent.
 * - `report`: log it, retry once, then stop (invalid); for a refused cursor, load again from null.
 */
export type Recovery = "reconnect" | "back-off" | "refresh-token" | "read-only" | "merge" | "stop" | "report";

const recoveries: Readonly<Record<BackendErrorKind, Recovery>> = {
  offline: "reconnect",
  unavailable: "reconnect",
  "rate-limited": "back-off",
  unauthorized: "refresh-token",
  forbidden: "read-only",
  conflict: "merge",
  "too-large": "stop",
  "not-found": "stop",
  invalid: "report",
};

export function recoveryFor(kind: BackendErrorKind): Recovery {
  return recoveries[kind];
}

export interface BackendErrorOptions {
  /** For `rate-limited` and `unavailable`: the backend's hint for how long to wait, in milliseconds. */
  retryAfterMs?: number;
  cause?: unknown;
}

/** An error from a backend, in the editor's terms. Messages are for logs, not for users, and never hold secrets. */
export class BackendError extends Error {
  override readonly name = "BackendError";
  readonly kind: BackendErrorKind;
  readonly retryAfterMs: number | undefined;

  constructor(kind: BackendErrorKind, message: string, options: BackendErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.kind = kind;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/**
 * True for a `BackendError`, including one made by another copy of this package (two bundles, two realms),
 * so it checks the shape rather than `instanceof`.
 */
export function isBackendError(value: unknown): value is BackendError {
  if (typeof value !== "object" || value === null) return false;
  const { name, kind } = value as { name?: unknown; kind?: unknown };
  return name === "BackendError" && typeof kind === "string" && (backendErrorKinds as readonly string[]).includes(kind);
}
