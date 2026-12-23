# Example: REST + Server-Sent Events backend (realtime)

Realtime collaboration and presence with nothing but HTTP. Clients send updates and presence with `POST`, load with `GET`, and hear the others over an event stream. The server stores and relays opaque bytes, and runs no CRDT code.

- `src/update-channel.ts`: `createSseUpdateChannel`, the `UpdateChannel` adapter.
- `src/presence-channel.ts`: `createSsePresenceChannel`, the `PresenceChannel` adapter.
- `src/server.ts`: `createSyncServer`, a small Node server on SQLite (`node:sqlite`). It is the reference for a server in any language.
- `src/operator.ts`: `backupDocument` (restore with a new incarnation) and `deleteReplacedUpdates`, for whoever runs the server.
- `test/conformance.test.ts`: the conformance kit against all of it. Every UpdateChannel and PresenceChannel rule runs; none is skipped.

Pair it with a `DocumentStore` (the [REST example](../rest/README.md), for instance) if you also want whole-document saves. When `updates` is present, the editor moves content through the channel only.

## The HTTP shape

| Request | Answer |
|---|---|
| `GET /documents/:id/events?for=updates` | an event stream: `hello`, then `update` (base64 bytes) |
| `GET /documents/:id/events?for=presence` | an event stream: `hello`, then `peer` and `leave` |
| `GET /documents/:id/updates?since=<cursor>` | `{ updates: [base64], cursor, hasMore }`; the adapter asks again while `hasMore` (see below) |
| `POST /documents/:id/updates` | body: the update bytes. `204` once committed |
| `POST /documents/:id/compact?upTo=<cursor>` | body: the merged update. `204` |
| `POST /documents/:id/presence` | `{ peerId, state }`, where `state: null` leaves. `204` |

Both take `&replaces=<peerId>`: a client that lost its connection names the stream it had, and the server closes that one if it is the same user's on the same document. A server can take many minutes to notice that a client has gone (a network switch, a laptop asleep). Until then the old stream would count against the limits below, and its peer would still show.

`hello` is `{ peerId, isReadOnly, maxUpdateBytes }`, so the editor knows the access and the limit before anyone types. The adapter reads the stream with `fetch`, not `EventSource`, because `EventSource` can't send the `Authorization` header and the token must never go in a URL.

Refusals: `401` signed out, `403` no access or read-only, `413` over a limit, `400` a malformed request or a cursor the server didn't issue (the adapter reports it as `invalid`), `410` a presence `peerId` whose stream is gone (the adapter reports it as `offline`; the reconnected stream's `hello` brings a new id and the adapter publishes again), `429` (too many open streams, or writes too fast; always with `Retry-After`, in seconds) and `5xx` with an optional `Retry-After`.

The adapter doesn't trust the server's paging either. `loadSince` refuses a page that says `hasMore` without moving the cursor (`invalid`), and stops after 1024 pages or 256 MiB of updates (`too-large`; the byte cap is the `maxLoadBytes` option). An event on the update stream is at most 6 MiB, one 4 MiB update as base64.

## How it keeps the UpdateChannel rules

This is the table-plus-pub/sub shape from [`docs/backend/update-channel.md`](../../../docs/backend/update-channel.md):

- **Storage:** `documents(id, incarnation, seq)`, `updates(document_id, seq, bytes)`, and `replaced_updates` for the 7-day recovery window.
- **Cursor:** `<incarnation>:<seq>`. It is parsed with a strict pattern, and the server checks that the incarnation is the current one and that `seq` isn't past the document's position. Otherwise the answer is `400`, which the adapter reports as `invalid`.
- **Send:** in one write transaction, `UPDATE documents SET seq = seq + 1 ... RETURNING seq` takes the next number while holding the document's lock, then the row is inserted. Writers to one document therefore commit in `seq` order, and no cursor skips a row. The server answers after the commit (SQLite WAL, `synchronous = FULL`), then relays the bytes, with no cursor, to the open streams.
- **Compaction:** in one transaction, the rows `upTo` covers move to `replaced_updates`, and the merged update takes their place at `seq = upTo`. A merged update is at most 4 MiB, one page of `GET /updates`, so every stored row can be loaded; a document past that stays uncompacted.
- **Restore:** `backupDocument(...).restore()` puts the rows back and sets a new incarnation in the same transaction. Every old cursor is then refused, and editors run restore recovery.

A stream that stops reading is cut once 8 MiB waits unsent, and the adapter treats a stream silent for 45 s (the server pings every 15 s) as dropped; either way it reconnects and catches up with `loadSince`.

One server process relays to its own streams. With several processes behind a load balancer, publish each committed update to a shared pub/sub (Postgres `LISTEN/NOTIFY`, Redis), and let every process relay what it hears. Presence needs the same.

## Limits per user

The server caps what one signed-in user can hold or send, so a copy of it has the pattern to build on. Each is an option (`limits`) with a default (`defaultLimits`):

| Limit | Default | Over it |
|---|---|---|
| open event streams per user (`maxStreamsPerUser`) | 20 | `GET /events` answers `429`, `Retry-After: 1` |
| open event streams per user on one document (`maxStreamsPerUserPerDocument`) | 8 | the same |
| writes per second on average (`writesPerSecond`), over `POST` updates, presence and compact | 20 | `429`, `Retry-After` the seconds until the next write is allowed |
| writes at once (`writeBurst`), the size of the token bucket | 100 | the same |

A stream counts until its connection closes or its client replaces it. At the limit the new stream is refused; the oldest isn't closed to make room, because with that many tabs open each one would keep closing another. The write allowance is a token bucket per user, on the server's own monotonic clock (not the injected `clock`). The adapters report a `429` as `rate-limited` with `retryAfterMs`, and the stream reader waits at least that long before it connects again. The allowances are in memory, per process: behind a load balancer, keep them in the shared store, or cap at the proxy. They don't cover `GET /updates` or a stream's own traffic, and limit nothing by IP address: put a proxy limit in front for that, and for users who haven't signed in.

## Presence

The server sets each peer's actor and display name from its own check of the token (`userFor`), so peers are `isVerified`. The state is the only thing a client controls, and it is capped at 4096 bytes of UTF-8 JSON. A peer id is good only for the stream it was issued on, and only for that stream's user.

A peer leaves when it publishes `null`, or when its stream closes. A stream closes on `close()`, a closed tab, or a lost connection. A peer whose stream stays open but which stops publishing is dropped after 30 s; while present, the adapter publishes again every 15 s. The adapter sends only the latest state, one request at a time, so states can't arrive out of order.

## Use it

Serve the API from the editor's own origin, or behind a reverse proxy on it (`/molat` below). The server sends no CORS headers: a browser on another origin sends a preflight `OPTIONS` without the `Authorization` header, gets `401`, and blocks every request, so the channels stay `offline`. Keeping one origin adds no CORS policy to get wrong.

```ts
import { createSsePresenceChannel, createSseUpdateChannel } from "@molat/example-backend-rest-sse";

// The page's own origin: https://editor.example.com serves the editor, and proxies /molat to the server.
const connection = { baseUrl: "/molat", token: identity.token };
const backend = {
  identity,
  updates: (documentId: string) => createSseUpdateChannel(connection, documentId),
  presence: (documentId: string) => createSsePresenceChannel(connection, documentId),
};
```

```ts
import { createSyncServer } from "@molat/example-backend-rest-sse/server";

createSyncServer({
  databasePath: "molat.sqlite",
  userFor: (token) => sessions.get(token), // your sign-in: { id, name }
  accessFor: (user, documentId) => "edit", // your permissions: "edit" | "read" | "none"
}).listen(8080);
```

Then open a document in `<molat-editor>` with `connectBackend(backend, documentId, element)`: see [Connect a backend to the editor](../../../docs/backend/connect.md).

## Run the kit

```bash
npx vitest run examples/backends/rest-sse
```

Updates run against a server in its own process, so `survives-restart` is a real crash (SIGKILL). Presence runs against a server in the test process that shares a manual clock with the channels, so the timing rules (`stale-dropped`, `republishes`) run in milliseconds.
