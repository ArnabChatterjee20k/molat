---
name: molat-backend-adapter
description: Connect the Molat editor to a developer's own backend. It finds out what the backend is (molat-server, Appwrite, Supabase, Firebase, PocketBase, plain REST, Postgres, Go or anything else), picks the @molat/backend contracts it can keep, writes the adapter and any server pieces, and runs the @molat/backend-conformance kit until every rule passes or is declared as a known gap with a tracked reason. Use it when someone asks to "connect Molat to my backend", "write a Molat adapter", "use Molat with Appwrite/Supabase/our API", or "make the conformance kit pass".
---

# Writing a Molat backend adapter

The editor asks a backend for a few small contracts, all in `@molat/backend`. An adapter maps them onto the developer's backend. The conformance kit, `@molat/backend-conformance`, then checks the adapter against every rule in `docs/backend/`.

**The goal is a kit run where every rule passes.** A rule may fail only as a declared known gap, with a reason the developer agreed to. Code that compiles but has not been through the kit is not an adapter yet.

## 0. Ground rules

- **Read before you write.** Read these in full:
  - `docs/backend/README.md`, and the page of each contract you implement: `document-store.md`, `update-channel.md`, `presence-channel.md`, `errors.md`, `identity.md`;
  - the kit's `README.md` (in `@molat/backend-conformance`).

  The rules are in those pages; this skill only points at them.
- **Never weaken the kit.** Don't edit the rules, wrap them to swallow failures, raise `settleMs` until a real bug hides, or skip a role you could create. If a rule looks wrong, tell the developer, with the rule id and the doc line it checks.
- **Ask before decisions that are the developer's**:
  - who may read and who may edit a document;
  - adding a server-side component (a function, a worker, an endpoint) to a backend that had none;
  - any known gap.
- **Treat every input as hostile.**
  - Documents, updates, cursors and presence states come from clients.
  - Server code caps body sizes before reading them.
  - Parse cursors with a strict pattern before they reach a query, and never put them into SQL as strings.
  - Look up ids that come from input in a `Map`, never in a plain object.
- **Keep tokens secret.** A token goes in a header, never in a URL, a log line or an error message.

## 1. Detect the backend

Look at what the project already has, and confirm what you find with the developer before you build on it.

| You find | It probably is | Start from |
|---|---|---|
| `@molat/server`, `molat-server` in compose files, a `/collab/` WebSocket | Molat's own server | Use `@molat/backend-molat`. There is no adapter to write: just configure it and run its kit test. |
| `appwrite` / `node-appwrite` | Appwrite: Databases, Realtime, Storage | `examples/backends/appwrite` when it exists, otherwise the REST + SSE example's rules mapped onto Appwrite |
| `@supabase/supabase-js` | Postgres with row-level security, plus Realtime | the storage shape in `update-channel.md` (it is SQL), with Realtime as the pub/sub |
| `firebase`, `firebase-admin` | Firestore and the Realtime Database | the REST + SSE example's rules; Firestore transactions for the counter |
| `pocketbase` | SQLite with realtime subscriptions | the REST + SSE example |
| `pg`, `postgres`, `drizzle-orm`, `prisma`, `knex` with Express, Fastify, Hono or Nest | your own Node server | `examples/backends/rest` (documents) or `examples/backends/rest-sse` (realtime) |
| `go.mod`, `Cargo.toml`, `pyproject.toml`, a Rails app | your own server in another language | the same two examples: port the server half, and keep the TypeScript adapter |
| only a REST API spec (OpenAPI) | an existing HTTP API | `examples/backends/rest`, with the routes mapped onto the API |

## 2. Choose the contracts

Ask the developer what they need. Then implement the fewest contracts that deliver it.

- **Saving documents, with no live collaboration:** `DocumentStore` only. This works on almost anything that can store JSON with a version: a row, a file, an object with an ETag.
- **Live collaboration:** `UpdateChannel`, plus `PresenceChannel` for cursors. This needs two things:
  - durable storage that can number writes **in commit order**;
  - some way to push to clients (WebSocket, SSE, a realtime service, or polling as a last resort).

  With `UpdateChannel`, content goes through the channel, and `DocumentStore` is optional.
- **Optional stores:** `assets` (uploads), `comments` and `unfurl` are optional. Add them only when asked; `optional-stores.md` has their rules.

**Check commit order before you promise realtime.** The cursor rules need a counter that commits in order: a row lock, a transaction on one counter document, or a single writer. A global auto-increment or a timestamp does not commit in order. If the backend has no such counter, tell the developer and choose with them:
- add a small server-side piece (a function or an endpoint) that takes a lock;
- or accept a documented known gap.

## 3. Build the server side (if any)

Follow the storage shape in `update-channel.md` ("A table-plus-pub/sub shape that fits"):

- **Tables:**
  - `documents(id, incarnation, seq)`;
  - `updates(document_id, seq, bytes)`;
  - `replaced_updates(...)`, kept for the recovery window.
- **`send`:** lock the document's row, take the next `seq`, insert the update, and commit. Answer only after the commit, then publish the bytes without a cursor.
- **Cursor:** `<incarnation>:<seq>`. Refuse anything malformed, from another incarnation, or beyond the current `seq`, with whatever your API maps to `invalid`.
- **Access:** check it on every call: `unauthorized` without valid credentials, and `forbidden` (or `not-found`) without access. Never trust an actor, a name or a peer id that the client sent. Stamp presence identity from your own session check.
- **Limits:** state `maxUpdateBytes` to the client: your real cap minus framing, divided by 4/3 if updates travel as base64. Answer 413 / `too-large` above it, never a dropped connection.
- **Restore:** a restore, or undoing a compaction, starts a new incarnation.

## 4. Write the adapter

- **Shape:** export one factory per contract, for example `createXDocumentStore(options)` or `createXUpdateChannel(documentId, options)`. Take `{ baseUrl or client, identity, fetch? }`. Hold no global state.
- **Errors:** map every failure to a `BackendError` (`errors.md`), and never throw a plain `Error` or a platform exception.

  | Your backend says | Kind |
  |---|---|
  | no or expired session (401) | `unauthorized` (call `identity.token()` once more first) |
  | not allowed (403) | `forbidden` |
  | missing (404) | `not-found` (but `DocumentStore.load` returns `null`) |
  | version mismatch (409, 412) | `conflict` |
  | too big (413, WebSocket close 1009) | `too-large` |
  | throttled (429) | `rate-limited`, with `Retry-After` |
  | server error (5xx) | `unavailable` |
  | network failure | `offline` |
  | malformed request or cursor (400) | `invalid` |

- **Status:** `UpdateChannel.status` goes `connecting` → `online` (with `isReadOnly` and `limits`), then `offline` with an `error` on a drop, and `closed` after `close()`.
  - Reconnect by yourself after `offline`, `unavailable` and `rate-limited`, with growing, jittered delays.
  - Don't reconnect after `unauthorized` or `forbidden`.
- **Settling:** every promise settles. `close()` makes pending calls reject with `offline`.
- **Live updates:** carry no cursor. Only `loadSince` returns one.

## 5. Wire up the kit

Create `<adapter>.conformance.test.ts` next to the adapter:

```ts
import { describeDocumentStore, describePresenceChannel, describeUpdateChannel } from "@molat/backend-conformance";

describeUpdateChannel("my backend", {
  open: (documentId, role) => createMyUpdateChannel(documentId, optionsFor(role)),
  roles: ["reader", "outsider", "signed-out"],
  maxUpdateBytes: 512 * 1024,
  settleMs: 1000, // about your slowest relay time; 150 (the default) is for in-process backends
}, { timeoutMs: 10_000 });
```

- **Roles:** make a test account for each, signed in once before the run:
  - `editor`;
  - `reader`, with read access only;
  - `outsider`, signed in but with no access to the test documents;
  - `signed-out`, with no token or an invalid one.

  Leave a role out only when the backend really can't make it, and say so.
- **Hooks:** give every hook the backend allows: `restart`, `backup`, `cursorBeyond`, `drop`, `advanceTime`, `displayNameOf`. A missing hook skips its rules, which is weaker than passing them. The kit README's hook table says what each must really do. In particular, `restart` must be a crash (SIGKILL), not a graceful restart.
- **Hosted backends** (Appwrite, Supabase, Firebase) can't crash on demand or move their clock, so four rules are skipped: `survives-restart`, `restore-recovery`, `stale-dropped` and `republishes`. Tell the developer which ones, and how to check them by hand: the provider's durability guarantee, and one manual run of the restore procedure.
- **CI without the real service:** stand up a local server, the developer's own or a container, as `examples/backends/*` do. When only the hosted service exists, mock it at the HTTP level. In that case, write down in the test file every behaviour of the service the mock assumes, and run the kit against the real service once before calling it done.

## 6. Run the kit until it passes

Run only this test, under a timeout:

```bash
timeout 600 npx vitest run path/to/my-backend.conformance.test.ts
```

Fix one failing rule at a time. Each failure message names the rule and the seed. To repeat a run exactly, pass `{ seed }`; other seeds look for rarer failures.

| Failure says | Usual cause |
|---|---|
| `was acknowledged, but a loadSince(null) right after it doesn't return it` | `send` resolves before the write commits (fire and forget, or a queue) |
| `after a crash and restart, acknowledged updates are missing` | writes are buffered in memory, or `fsync` / `synchronous` is off |
| `following cursors from loadSince lost updates` | the cursor is taken from a counter that doesn't commit in order (auto-increment, timestamp) |
| `subscribe passed a cursor with live updates` | the live listener is called with a second argument |
| `its cursor moved backwards` | the cursor is computed from the request instead of from what was returned |
| `loadSince with a cursor from another document`, `loadSince with a malformed cursor`, `beyond the backend's current position` | the cursor isn't parsed and checked against the document's incarnation and position |
| `wasn't refused as invalid, so the editor never re-sent` | a restore kept the old incarnation |
| `by a signed-in client without access` ... `but resolved` | access is checked only on create, or not on reads |
| `with no or invalid credentials` ... `but rejected with` `"offline"` | the server refuses before the client can read the status (for example an HTTP 401 on a WebSocket upgrade). Close with a code the client can read, or check access over HTTP first |
| `states no limits.maxUpdateBytes`, or `the stated limit` ... `is above the one the backend enforces` | the limit isn't stated in `limits` / `status.limits`, or base64 and framing weren't subtracted |
| `it must report too-large, never offline` | an oversize message drops the connection. Refuse it before sending, and map 413 / 1009 to `too-large` |
| `was listed among its own peers` | the adapter doesn't filter out its own peer id |
| `a peer's actor was taken from the state it published` | the presence actor comes from the client, not from the session |
| `send after close` ... `did not settle` | `close()` doesn't abort pending requests |

Flaky failures count. If a rule passes once and fails on the next run, the adapter has a race: fix it, don't re-run until green. Run the file three times in a row before calling it done.

## 7. Known gaps

Declare a gap only when the backend can't keep a rule today, the developer agrees, and the fix is tracked (an issue, or a vendor ticket). Name how the rule fails, so another break in the same rule still shows:

```ts
describeUpdateChannel("my backend", subject, {
  knownGaps: { "survives-restart": { reason: "issue #123: writes are flushed every 200 ms", failsWith: "after a crash and restart" } },
});
```

A gap test fails once the backend starts keeping the rule. Remove the entry then.

## 8. Hand back

Report to the developer:
- the contracts implemented, and the files;
- the kit result, copied from the real run (passed, skipped and why, known gaps with their reasons);
- any server-side changes;
- what they still need to check by hand (skipped rules on a hosted backend, a real-service run if CI uses a mock).
