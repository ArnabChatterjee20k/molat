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
 * - **Conflicts** are resolved in the editor, not the backend, and never by silently overwriting. On `conflict` the
 *   editor loads the current version. With the host's merge hook it saves the merge on that version. Without one it
 *   keeps the local version as a draft: through `create` when the store has it; else in the local store (@molat/offline)
 *   when there is one; else in memory, warning before the page unloads and offering export (JSON, and Markdown when
 *   @molat/format is available). It shows the conflict, and overwrites the other writer's version only if the user
 *   chooses to. A draft is never lost silently.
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
  /**
   * Optional. Creates a new document under an id the backend chooses (so it is listed and permissioned like any
   * other), and returns the id and version. The editor uses it to keep a conflict's local version as a draft.
   */
  create?(doc: Doc): Promise<{ readonly documentId: string; readonly version: string }>;
}
