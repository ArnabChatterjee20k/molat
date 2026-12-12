# REST + Server-Sent Events backend: realtime collaboration and presence

This example implements realtime collaboration (`UpdateChannel`) and presence (`PresenceChannel`) with plain HTTP. POST requests write, and a Server-Sent Events stream pushes changes to each client. Updates are stored the way [`docs/backend/update-channel.md`](../../../docs/backend/update-channel.md) suggests, here in SQLite.

| File | What it is |
|---|---|
| `src/sse-backend.ts` | The adapter: `createSseUpdateChannel(documentId, options)` and `createSsePresenceChannel(documentId, options)`. This part ships to the browser. |
| `src/event-stream.ts` | An SSE reader over `fetch`, so the token goes in the `Authorization` header and never in the URL, as it would with `EventSource`. It caps each event's size and reads in linear time. |
| `src/server.ts` | A Node server on `node:sqlite`, with bearer tokens. |
| `test/conformance.test.ts` | Runs the conformance kit's UpdateChannel and PresenceChannel rules against the adapter and the server. |

## The HTTP shape

| Call | Request | Success |
|---|---|---|
| live updates | `GET /documents/:id/events?topic=updates` | an event stream. First `hello` `{ peerId, isReadOnly, maxUpdateBytes }`, then `update` events, each one update as base64 |
| `send` | `POST /documents/:id/updates`, the update as the raw body | 204, once committed |
| `loadSince` | `GET /documents/:id/updates?since=<cursor>` (no `since` for `null`) | 200 `{ updates: base64[], cursor }` |
| `compact` | `POST /documents/:id/compact` `{ merged: base64, upTo }` | 204 |
| presence stream | `GET /documents/:id/events?topic=presence` | `hello`, then `peers` events with the full list |
| `publish` | `POST /documents/:id/presence` `{ peerId, sequence, state }` (`state: null` leaves) | 204 |

Errors map to `BackendError` kinds:

| Status | Kind |
|---|---|
| 400 | `invalid`, including a cursor the server didn't issue |
| 401 | `unauthorized` |
| 403 | `forbidden` |
| 413 | `too-large` |
| 429 | `rate-limited` |
| 5xx | `unavailable` |
| a failed connection | `offline` |

## How it keeps the rules

- **No cursor skips an update.** `send` takes the next number from the document's row and inserts the update in the same write transaction. In Postgres, that is `update documents set seq = seq + 1 where id = $1 returning seq` inside the transaction that inserts. Writers to one document therefore commit in order. The cursor is `<incarnation>:<seq>`, and the server parses and checks it before using it.
- **Saved means committed.** The 204 goes out after the commit, with `synchronous = full`. Only then is the update published to the streams.
- **Restores start a new incarnation.** `server.backup(id).restore()` puts the rows back and makes a new incarnation. Every older cursor is then refused with `invalid`, and each editor re-sends what the restore lost.
- **Presence identity comes from the token.** The server stamps `actor` and `displayName` from its own user record, and ignores anything in `state`.
  - A peer id is the stream's own, and only the user who opened that stream can publish under it.
  - `sequence` makes sure a late request never replaces a newer state.
  - Closing the stream is the leave.
  - A peer silent for 30 s is dropped. The adapter re-publishes every 15 s.
- **Reconnects.** After a drop, or after `offline`, `unavailable` or `rate-limited`, the stream reconnects with growing, jittered delays. A request on a pooled connection the server has since closed is tried once more on a new one. This is safe because duplicate updates are harmless.

## Use it

```ts
import { createSsePresenceChannel, createSseUpdateChannel } from "./sse-backend.ts";

const options = { baseUrl: "https://api.example.com", identity: { token: () => session.accessToken() } };
const backend = {
  identity: { actor: { kind: "user", id: user.id }, token: () => session.accessToken() },
  updates: (documentId: string) => createSseUpdateChannel(documentId, options),
  presence: (documentId: string) => createSsePresenceChannel(documentId, options),
};
```

## Moving it to production

- **Use your own database.** Postgres with the same three tables works; keep the row lock in `send`.
- **Fan out across instances.** With more than one server process, publish updates and presence through Postgres `LISTEN/NOTIFY` or Redis.
- **Clean up replaced rows.** Run a scheduled job that deletes `replaced_updates` rows older than `replacedUpdateRetentionMs` (7 days).
- **Tune the limit.** Set `maxUpdateBytes` to your real limit. The server states it in `hello`, and the adapter refuses a bigger update before sending it.

## Check it

```bash
npx vitest run examples/backends/rest-sse
```

All 27 UpdateChannel and PresenceChannel rules run, including these:
- `survives-restart`: the server is killed and started again on the same SQLite file;
- `restore-recovery`;
- the compaction rules;
- `stale-dropped` and `republishes`, on a manual clock.
