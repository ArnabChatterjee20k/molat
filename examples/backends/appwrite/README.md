# Example: Appwrite backend

The Molat editor on an [Appwrite](https://appwrite.io) project, through Appwrite's public web SDK (`appwrite`). Nothing runs on a server of your own.

| Contract | Appwrite service | File |
|---|---|---|
| `UpdateChannel` | TablesDB rows, plus Realtime row events | `src/update-channel.ts` |
| `PresenceChannel` | Presences, plus Realtime presence events | `src/presence-channel.ts` |
| `DocumentStore` | TablesDB rows, one per saved version | `src/document-store.ts` |
| `AssetStore` | Storage | `src/asset-store.ts` |

```ts
import { createAppwriteBackend } from "@molat/example-backend-appwrite";
import { Client } from "appwrite";

const client = new Client().setEndpoint("https://<region>.cloud.appwrite.io/v1").setProject("<project id>");
// ...sign in with Account as your app already does; the session cookie is used from then on.
const backend = createAppwriteBackend({ client }, identity);
```

Then open a document in `<molat-editor>` with `connectBackend(backend, documentId, element)`: see [Connect a backend to the editor](../../../docs/backend/connect.md).

## Set up the project

Create these in the Appwrite console or with the Appwrite CLI. The names are the defaults; `databaseId`, `editorLabel` and `memberLabel` can be changed in the options.

**Web platform.** Add the hostname your editor is served from (`localhost` while developing) under the project's platforms. Appwrite answers a browser only from those, so without it every call fails and the channels stay `offline`.

**Who may do what.** Access uses [user labels](https://appwrite.io/docs/products/auth/labels), which only your server or the console can set:

- `molat-member` for everyone who may read;
- `molat-member` and `molat-editor` for everyone who may edit.

This gives one workspace with readers and editors. Access per document (for example a team per document) needs changes to the adapters: row security on, with per-row permissions in `createRow`, and the team's role in place of `label:molat-member` for presence logs and uploaded files. The adapters as written rely on table-level access and the member label.

**Database `molat`**, with three tables. Every table has row security off, read for `label:molat-member` and create for `label:molat-editor`, and nothing else: no update, no delete.

| Table | Columns | Unique index |
|---|---|---|
| `updates` | `documentId` string(64), `seq` integer, `bytes` string(700000) | `documentId`, `seq` |
| `incarnations` | `documentId` string(64), `incarnation` string(36) | `documentId` |
| `documents` | `documentId` string(64), `version` integer, `doc` string(1048576) | `documentId`, `version` |

**Storage bucket `assets`**: file security on, create for `label:molat-member`, a maximum file size, and the extensions you accept.

**Presences** need no setup. Each log is readable by `label:molat-member`. The presence channel ignores any log that isn't: Appwrite lets a user grant only roles they hold, so such a log may come from a signed-in user who isn't a member. It also shows at most 8 peers per user (`maxPeersPerActor`), the most recently updated, so one user's flood of logs can't bury the others. That cap limits what is shown, not what is listed: see the list ceiling under Known limits.

## How it keeps the rules

- **No row lock, still no skipped cursors.** Appwrite has no row lock to take the next `seq` under. A client claims `seq` n+1 only after it has seen n. The unique index on (`documentId`, `seq`) lets exactly one claim win, and the loser looks again. Seq n+1 therefore never exists before n, so `seq`s commit in order with no gaps, and a cursor `<incarnation>:<seq>` can't skip one. Under heavy contention on one document a send retries, and after 25 lost claims it rejects with `unavailable`, which the editor retries.
- **Saved** means Appwrite answered the `createRow`. Appwrite commits a row before it answers.
- **Versions** (`DocumentStore`) are rows that are never changed. A save on version n creates version n+1, and the unique index on (`documentId`, `version`) makes two saves on n conflict. Old versions stay as history; delete them on a schedule if you don't want them.
- **Signed out and forbidden.** Appwrite answers a guest and a signed-in user without permission with the same 401 (`user_unauthorized`). The adapters therefore ask `account.get()` first: if that fails, the error is `unauthorized`. A 401 after that is `forbidden`, unless asking again shows the session has ended.
- **Realtime is fast, not certain.** The SDK opens its socket 50 ms after the first `subscribe`, and Realtime delivers nothing during a reconnect. A subscribed update channel therefore also polls every 3 s (`pollMs`) for rows after the last one it listed, and delivers any Realtime missed. The presence channel lists the present peers just as often, and never lets a list replace a newer state or bring back a peer that has left.
- **Presence identity.** Appwrite stamps each presence log with the `userId` of the session that wrote it. That id is the peer's actor, so peers are verified. The document id and the state travel in the log's metadata, which is untrusted: a state over 4096 bytes, written by a client that bypassed the adapter, is dropped by everyone who receives it. Appwrite keeps no display names that clients can read, so peers have none, and the editor shows the actor id.
- **Updates as base64** in a 700 000-character column: 699 052 characters hold 512 KiB, the stated `maxUpdateBytes`.

## What the kit skips here, and how to check it yourself

A hosted backend can't be crashed, restored or have its clock moved from a test, so these rules are skipped:

| Rule | Check it this way |
|---|---|
| `survives-restart` (both contracts) | Appwrite answers a `createRow` after the commit. Read your plan's durability and backup guarantee. |
| `restore-recovery` | After restoring the database from a backup, give every restored document a new `incarnation` (update its row in `incarnations`) **before** you let clients back in. Every old cursor is then refused, and editors send what the backup lost. Rehearse it once on a copy. |
| `compaction-*` | This adapter has no `compact`, because Appwrite can't replace many rows in one atomic step from a client. The log only grows. To compact, run an Appwrite Function with the server SDK that merges a document's updates with Yjs inside a transaction, keeps the merged update at the last `seq`, and keeps the old rows for 7 days. |
| `stale-dropped`, `republishes` | Logs expire 30 s after the last publish (`expiresAt`), and receivers drop expired peers. The channel publishes again every 15 s. |

## Known limits

- **Realtime fans out per table.** Every subscribed client receives every update row it may read, not only those of its own document, and drops the others. The SDK can pass Realtime queries (`Query.equal("documentId", ...)`) to filter on the server, if your Appwrite version supports them.
- **The presence list reads at most 1000 logs.** Each list reads at most 10 pages of 100 presence logs across the whole project, not only the document's own (`listAll` in `src/presence-channel.ts`). A project with more live logs than that, which one member can cause alone by writing many logs, leaves the rest out of every list. A peer whose log is past the ceiling still arrives through Realtime on its next publish, within 15 s, and is missed only while Realtime is down or before its socket opens. For a larger project, filter the list by document (a `Query.equal` on the metadata, if your Appwrite version supports it) or cap logs per user on the server, for example with an Appwrite Function.
- **Realtime with a JWT** puts the JWT in the socket URL, which is how the SDK works. In the browser, prefer the session cookie (a custom domain for your Appwrite endpoint), which keeps credentials out of URLs.
- **Mocked in CI.** CI runs the kit against `test/mock-appwrite.ts`, which serves only the calls these adapters make, with Appwrite's paths, response shapes, error types and permission rules. Running the kit against a real project is issue #175. Until then, run your own check against a project set up as above before relying on this example.

## Run the kit

```bash
npx vitest run examples/backends/appwrite
```
