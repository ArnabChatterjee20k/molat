# Errors

Every contract rejects with a `BackendError` from `@molat/backend`. It has a `kind`, an optional `retryAfterMs`, and a message for logs. Adapters translate their backend's errors (HTTP statuses, close codes, SDK exceptions) into one of these kinds. Messages never hold secrets or tokens.

```ts
import { BackendError } from "@molat/backend";

if (response.status === 409) throw new BackendError("conflict", "document changed since it was loaded");
if (response.status === 429) throw new BackendError("rate-limited", "slow down", { retryAfterMs: 5000 });
```

`isBackendError(value)` checks the shape, not `instanceof`, so it also recognises errors made by another copy of the package.

## Kinds, and what the editor does

`recoveryFor(kind)` returns the editor's recovery. This table is checked against the code in CI.

| Kind | Recovery | When to use it | What the editor does |
|---|---|---|---|
| `offline` | `reconnect` | The backend can't be reached (network down, DNS, connection dropped, timeout). Never for a message that was too big: that is `too-large`. | Keeps edits locally and reconnects with jittered, growing backoff. |
| `unavailable` | `reconnect` | The backend is up but can't serve now (restarting, overloaded, its storage is down). HTTP 502, 503, 504. | Same as `offline`; waits at least `retryAfterMs` when given. |
| `rate-limited` | `back-off` | Too much, too fast. HTTP 429. | Waits at least `retryAfterMs`, then retries with growing backoff. |
| `unauthorized` | `refresh-token` | Credentials missing, expired or revoked. HTTP 401. | Calls `identity.token()` and retries once. A second `unauthorized` stops and asks the host to sign in again. |
| `forbidden` | `read-only` | Valid credentials that may not do this, such as editing with read access. HTTP 403. | Stops sending changes and shows the document as read-only. |
| `conflict` | `merge` | A save was based on a version that is no longer current. HTTP 409 or 412. | Loads the current version and merges with the host's hook. Without a hook it keeps the local version as a draft and lets the user choose; it never overwrites silently. |
| `too-large` | `stop` | A change, a document or a file is over a size limit, including a transport's "message too big" (WebSocket close 1009, HTTP 413). Retrying won't help. | Never re-sends it. For an update: stops sending in every tab, keeps the local copy, and offers to reload or export (dropping unsent edits only with the user's consent). For presence: sends less. The editor checks each edit against the limit as it is made, so this is rare. |
| `not-found` | `stop` | The document, thread or asset doesn't exist (for example, deleted while open). HTTP 404. | Stops and tells the user. `DocumentStore.load` returns null instead of throwing this. |
| `invalid` | `report` | The backend refused what the adapter sent as malformed, including a cursor it didn't issue for the document's current incarnation. HTTP 400 or 422. | For a cursor: loads again from `null`, then sends its own state's diff against what it loaded, so anything the backend lost is restored ([restore recovery](update-channel.md)). Otherwise logs it, retries once, then stops. |

## Timeouts

Every promise a contract returns must settle. The editor also gives each call `defaultTimeoutMs` (10 s) and treats a call that takes longer as `offline`.

## WebSocket close codes from molat-server

An adapter for molat-server maps each close to a kind, by its code. Each cause has one fixed reason string, for logs and messages; act on the code, not the reason. Codes 4400–4499 mean "don't retry without a change": y-websocket never reconnects after them. Codes 4500–4599 mean "retry later, with backoff". `apps/server/test/server.test.ts` checks this table against the server's codes.

| Close code | Name | Reason strings | Kind | What the client does |
|---|---|---|---|---|
| `4400` | `malformedMessage` | `malformed message`, `unknown message type`, `unknown sync type`, `binary messages only`, `too many presence ids` | `invalid` | Reports it; reconnecting sends the same thing again. |
| `4401` | `authorizationExpired` | `authorization expired`, `authorization revoked` | `unauthorized` | Gets a fresh token and reconnects once; a second 4401 stops. |
| `4403` | `readOnly` | `read only` | `forbidden` | Reconnects read-only. |
| `4413` | `documentTooLarge` | `document too large` | `too-large` | Never re-sends the refused change. |
| `4503` | `unavailable` | `authorization unconfirmed` | `unavailable` | Reconnects with backoff. The server can't reach its auth backend; while it can't, upgrades answer HTTP 503. |
| `4529` | `rateLimited` | `too many messages`, `too many bytes`, `too many connections`, `too many messages before sync`, `too many requests waiting for storage` | `rate-limited` | Reconnects with growing backoff. |
| `1009` | | (WebSocket "message too big") | `too-large` | As 4413. |
| `1011` | | `document unavailable` | `unavailable` | The document couldn't be loaded; reconnects with backoff. |
| `1012` | | `server restarting` | `unavailable` | Reconnects with backoff. |
