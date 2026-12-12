# Plain REST backend: `DocumentStore` only

This is the smallest backend Molat can use: load and save whole documents over HTTP, with a version for conflicts. It has no realtime. The editor saves on change, and finds out about other writers through versions.

| File | What it is |
|---|---|
| `src/rest-document-store.ts` | The adapter: a `DocumentStore` over `fetch`. This part ships to the browser. |
| `src/server.ts` | A small Node server that answers the REST shape in [`docs/backend/document-store.md`](../../../docs/backend/document-store.md). It keeps one JSON file per document and checks bearer tokens. |
| `test/conformance.test.ts` | Runs the conformance kit's DocumentStore rules against the adapter and the server. |

## The HTTP shape

| Call | Request | Success | Errors |
|---|---|---|---|
| `load` | `GET /documents/:id` | 200 `{ doc, version, isReadOnly? }`; 404 means the document doesn't exist, and `load` returns `null` | 401, 403 |
| `save` | `PUT /documents/:id` with `If-Match: <version>`, or `If-None-Match: *` to create | 200 `{ version }` | 412 (`conflict`), 404 (`not-found`), 413, 401, 403 |
| `create` | `POST /documents` | 201 `{ documentId, version }` | 413, 401, 403 |

The adapter maps statuses to `BackendError` kinds:

| Status | Kind |
|---|---|
| 401 | `unauthorized` (it asks `identity.token()` once more first) |
| 403 | `forbidden` |
| 404, 410 | `not-found` |
| 409, 412 | `conflict` |
| 413 | `too-large` |
| 429 | `rate-limited`, with `Retry-After` |
| 5xx | `unavailable` |
| a failed fetch | `offline` |

## Use it

```ts
import { createRestDocumentStore } from "./rest-document-store.ts";

const backend = {
  identity: { actor: { kind: "user", id: user.id }, token: () => session.accessToken() },
  documents: createRestDocumentStore({ baseUrl: "https://api.example.com", identity: { token: () => session.accessToken() } }),
};
```

## Bring your own server

Any server that answers the table above works: Express, Go, Rails, or a serverless function. Its rules are:

- **Check and write the version in one atomic step.** In SQL, use `update documents set doc = $3, version = $4 where id = $1 and version = $2`, and check that one row changed. This server does the check and the write with no `await` in between.
- **Reply only once the document is durable.** This server writes to a temporary file, calls `fsync`, and then renames it over the old file.
- **Treat the body as untrusted.** This server caps its size (8 MiB) and its nesting depth (512) before parsing it. It only accepts ids that match `[A-Za-z0-9_-]{1,64}`.

## Check it

```bash
npx vitest run examples/backends/rest
```

The kit runs every DocumentStore rule, including `survives-restart`: it kills the server and starts a new one on the same directory. To check your own server, point `baseUrl` at it in `test/conformance.test.ts`, give each role a token, and drop `restart` if you can't crash your server from a test.
