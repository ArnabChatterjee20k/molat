# Example: plain REST backend (DocumentStore only)

The smallest backend the Molat editor can use: load and save whole documents over HTTP. There's no realtime. The editor saves when the document changes and detects conflicts by version.

- `src/document-store.ts`: the adapter, `createRestDocumentStore`. It runs in the browser.
- `src/server.ts`: a small Node server, `createRestServer`, on SQLite (`node:sqlite`). Use it as is, or as the reference for your own server in any language.
- `test/conformance.test.ts`: the conformance kit against the two over real HTTP. For `survives-restart` it crashes the server for real with SIGKILL.

## The HTTP shape

| Request | Answer |
|---|---|
| `GET /documents/:id` | `200 { doc, version, isReadOnly }`, or `404` when it doesn't exist |
| `PUT /documents/:id` with `If-Match: "<version>"` | `200 { version }`, or `412` when that version is no longer current (or the document is gone) |
| `PUT /documents/:id` with `If-None-Match: *` | `200 { version }`, or `412` when the document already exists |
| `POST /documents` | `201 { documentId, version }`: a new document under an id the server picks (the editor keeps conflict drafts this way) |

Every request carries `Authorization: Bearer <token>`. The server refuses with:

- `401` when the token is missing or unknown;
- `403` when the user has no access, or only read access;
- `400` when the body is malformed or isn't valid UTF-8;
- `413` when the document is too large;
- `429` or `5xx`, with an optional `Retry-After`.

The adapter turns each refusal into the `BackendError` kind the editor expects (see `errorFor`). After a `401` it retries once with a fresh token.

Whatever language your server is written in, it must get these right:

- **The version check and the write are one step.** Here that step is a single `UPDATE ... WHERE id = ? AND version = ?`. In another database, use a conditional write or a row lock. Two saves on the same version must never both succeed.
- **Saved means on disk.** Answer only after the write is durable. Here, SQLite runs in WAL mode with `synchronous = FULL`.
- **The document is untrusted.** Cap its size before reading all of it, refuse a body that isn't valid UTF-8 (a lenient decoder replaces each bad byte with a 3-byte U+FFFD, so the stored text can outgrow the cap), and cap its nesting depth before parsing it.

## Use it

Serve the API from the editor's own origin, or behind a reverse proxy on it (`/molat` below). The server sends no CORS headers, so a browser blocks every request from a page on another origin, and the store reports `offline`.

```ts
import { createRestDocumentStore } from "@molat/example-backend-rest";

const backend = {
  identity,
  documents: createRestDocumentStore({ baseUrl: "/molat", token: identity.token }),
};
```

```ts
import { createRestServer } from "@molat/example-backend-rest/server"; // Node only

createRestServer({
  databasePath: "documents.sqlite",
  userFor: (token) => sessions.get(token)?.userId, // your sign-in
  accessFor: (userId, documentId) => "edit", // your permissions: "edit" | "read" | "none"
}).listen(8080);
```

Then open a document in `<molat-editor>` with `connectBackend(backend, documentId, element)`: see [Connect a backend to the editor](../../../docs/backend/connect.md). It saves, retries and handles conflicts.

## Run the kit

```bash
npx vitest run examples/backends/rest
```
