import type { Doc } from "@molat/engine";

/** A document as loaded: its content and the version a save must be based on. */
export interface LoadedDocument {
  readonly doc: Doc;
  /** Opaque: an etag, a row version, a hash. Compared only for equality. */
  readonly version: string;
  /** True when this identity may read but not save. The editor opens read-only instead of failing on save. */
  readonly isReadOnly?: boolean;
}

/**
 * Load and save whole documents as plain JSON (the Molat `Doc`). The simplest backend: a REST endpoint,
 * a database row or a file. No realtime: the editor saves on change (debounced) and detects conflicts by version.
 *
 * Rules:
 * - **Saved** means `save` resolved: the document is stored and a later `load` returns it (or something newer).
 *   It must survive a restart of the backend.
 * - **Versions.** `save` stores only when the current version equals `baseVersion`, and returns the new version.
 *   `baseVersion: null` means "create; the document must not exist yet". Otherwise it rejects with `conflict`.
 *   The check and the write are one atomic step: two saves on the same base never both succeed.
 * - **Conflicts** are resolved in the editor, not the backend: it loads the current version, calls the host's
 *   merge hook (or keeps the local copy and shows the conflict), and saves again on the version it loaded.
 * - **Errors** reject with a `BackendError`: `unauthorized`, `forbidden` (read-only), `not-found` (save to a
 *   deleted document), `conflict`, `too-large`, `rate-limited`, `unavailable`, `offline`.
 * - **The document is data.** It came from a client: a backend that reads it (search, previews) treats it as
 *   untrusted, with a size cap. Molat validates it again on load.
 * - **When `UpdateChannel` is also present**, the editor loads and saves content through the channel, not here.
 */
export interface DocumentStore {
  /** The document, or null when it doesn't exist. */
  load(documentId: string): Promise<LoadedDocument | null>;
  save(documentId: string, doc: Doc, baseVersion: string | null): Promise<{ readonly version: string }>;
}
