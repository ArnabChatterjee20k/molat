# DocumentStore: load and save whole documents

The simplest backend: one JSON document per id, with a version for conflicts. A REST endpoint, a database row or a file is enough. There is no realtime: the editor saves on change (debounced), and finds out about other writers through versions.

```ts
interface LoadedDocument {
  readonly doc: Doc;              // the Molat document, plain JSON
  readonly version: string;       // opaque: an etag, a row version, a hash
  readonly isReadOnly?: boolean;  // this identity may read but not save
}

interface DocumentStore {
  load(documentId: string): Promise<LoadedDocument | null>;   // null: doesn't exist
  save(documentId: string, doc: Doc, baseVersion: string | null): Promise<{ readonly version: string }>;
}
```

## Rules

1. **Saved** means `save` resolved. The document is stored, a later `load` returns it (or something newer), and it survives a restart of the backend.
2. **Versions are compared, never parsed.** `save` stores only when the current version equals `baseVersion`, then returns the new version. `baseVersion: null` means "create; the document must not exist yet". In any other case it rejects with `conflict`.
3. **Check and write are one atomic step.** Two saves on the same base never both succeed. In SQL: `update … where id = $1 and version = $2`, and check one row changed. Over HTTP: `If-Match`, answering 412 on a mismatch.
4. **Conflicts are resolved in the editor.** On `conflict`, the editor loads the current version and calls the host's merge hook with the base, its own and the current document. Without a hook, it keeps the local copy and shows the conflict to the user. Then it saves on the version it loaded.
5. **Read-only.** Return `isReadOnly: true` from `load`, so the editor opens read-only instead of failing on the first save. `save` still rejects with `forbidden`.
6. **Errors** are `BackendError`s: `unauthorized`, `forbidden`, `not-found` (saving a document that was deleted), `conflict`, `too-large`, `rate-limited`, `unavailable` and `offline`. `load` returns null for a missing document instead of throwing. See [errors](errors.md).
7. **The document is untrusted data.** It came from a client. If your backend reads it (search, previews, exports), cap its size and treat it as hostile input. Molat validates it again on load.
8. **When an `UpdateChannel` is also provided**, the editor loads and saves content through the channel, not here.

## A REST shape that fits

| Call | Request | Success | Errors |
|---|---|---|---|
| `load` | `GET /documents/:id` | 200 with `{ doc, version, isReadOnly? }`, or 404 (`load` returns null) | 401, 403, 429, 5xx |
| `save` | `PUT /documents/:id` with `If-Match: <baseVersion>` (or `If-None-Match: *` to create) and the `Doc` as the body | 200 with `{ version }` | 409 or 412 (`conflict`), 413, 401, 403, 404, 429, 5xx |
