# UpdateChannel: realtime collaboration as opaque bytes

Realtime collaboration for one document. Clients merge updates themselves with a CRDT, so your backend only **stores and relays bytes**: it runs no CRDT code and never reads the updates. Any storage plus any pub/sub fits: a database table plus Appwrite or Supabase Realtime, Firebase, Pusher or Ably, a WebSocket, or Server-Sent Events plus POST. Updates may travel as base64 in JSON.

```ts
interface UpdateChannel {
  readonly status: ChannelStatus;   // { state: "connecting" | "online" | "offline" | "closed", isReadOnly?, limits?, error? }
  readonly limits?: ChannelLimits;  // { maxUpdateBytes? }
  onStatus(listener: (status: ChannelStatus) => void): Unsubscribe;
  send(update: Uint8Array): Promise<void>;                            // resolves once saved
  subscribe(listener: (updates: readonly Uint8Array[]) => void): Unsubscribe;   // no cursors
  loadSince(cursor: string | null): Promise<{ updates: readonly Uint8Array[]; cursor: string }>;
  compact?(merged: Uint8Array, upTo: string): Promise<void>;          // optional, with safeguards
  close(): void;
}
```

The editor gets one channel per open document from `Backend.updates(documentId)`, and closes it when the document closes.

## Rules

1. **Delivery is at least once, in any order.** Applying an update twice, or updates in a different order, gives the same document. So a backend may redeliver, and may deliver in any order.
2. **No idempotency key.** Updates don't carry ids, because duplicates are harmless. A backend that wants to drop duplicate rows can compare the bytes or a hash of them.
3. **Echo is optional.** A client may or may not get its own updates back.
4. **Saved.** When `send` resolves, the update is **durably stored**:
   - every later `loadSince(c)` returns it (or a compaction that includes it), unless `c` already covers it (rule 7);
   - it survives a restart or crash of the backend.

   Resolving earlier, for example once the update is only in memory or only published to pub/sub, breaks this rule. The editor uses "saved" to tell users their work is safe, and @molat/offline uses it to decide what it may delete locally.
5. **A rejected `send`** may or may not have been stored. The editor sends the update again later, which is safe (rule 1). The one exception is `too-large` (rule 6).
6. **Too large.** Yjs needs every update from a client, in order, before it can apply that client's later ones. So one refused update would leave every later edit from that client stuck on every other client.
   - **Every `send` is at most `maxUpdateBytes`.** The backend refuses a bigger one with `too-large`. Editors and wrappers (such as @molat/offline catching up after being offline) send stored updates one by one, or in batches under the limit, never one merged diff over it. One large edit, such as a long document pasted at once, is split into several updates under the limit (@molat/offline does this for you).
   - **State your limit.** Set `limits.maxUpdateBytes`, on the channel or in `status.limits` once connected. State the real one: your transport's or your storage's cap, minus framing (the message envelope, JSON field names), divided by 4/3 if updates travel or are stored as base64. For example, a 1 MiB document cap with base64 in JSON gives about 760 KiB.
   - **"Message too big" is `too-large`.** Report a transport's refusal of a big message (WebSocket close 1009, HTTP 413) as `too-large`, never as `offline`. `offline` would make the editor reconnect and send the same update again, forever.
   - **The editor checks each edit as it is made**, against the last known limit, and refuses an edit over it (such as a huge paste) **before** it enters the document, with a message to the user.
     - Wrappers keep the last known limit with the local copy, so edits made offline are checked too.
     - Before any limit has been learned, the editor uses `defaultMaxUpdateBytes` (512 KiB).
     - It checks again at send.
   - **If `send` still rejects with `too-large`**, the editor never re-sends that update. It stops sending, keeps its local copy, and offers to reload the document from the backend or to export it. Unsent local edits are dropped only if the user agrees.
   - **Several tabs:** the tab that got `too-large` tells the others, so none of them sends that update.
7. **Cursors come only from `loadSince`.** Live updates from `subscribe` carry no cursor.
   - On every connect and reconnect, the editor **subscribes first, then calls `loadSince(lastCursor)`**, so no update falls into the gap between the two. Duplicates from the overlap are harmless.
   - It also calls `loadSince` periodically and when idle, to move its cursor forward.
   - A cursor is an opaque string made only by the backend. It stands for a set of stored updates, the ones it **covers**, and never moves backwards.
   - `loadSince(null)` returns everything. `loadSince(c)` returns every stored update `c` doesn't cover, and may also return some it does.
   - **A cursor never covers an update its holder doesn't have.** The cursor `loadSince` returns covers only updates it returned, or that `c` already covered. Watch out for sequence numbers that commit out of order: if update 11 commits before update 10, a cursor "up to 11" handed out in between would skip 10 for good. The storage shape below avoids this.
8. **Cursors are checked.** A cursor names the document's **incarnation**: an id made when the document is created, and made again when it is restored from a backup, deleted and created again, or when a compaction is undone.
   - `loadSince` parses the cursor and rejects with `invalid` when this backend didn't issue it for the document's current incarnation: malformed, from another document, from an older incarnation, or beyond the current position.
   - **Restore recovery.** On `invalid`, the editor loads again from `null`, then **sends the diff of its own state against what it just loaded** (in Yjs, `encodeStateAsUpdate(doc, stateVectorOfLoaded)`). Whatever the backend lost is then stored again, and later edits from this client don't depend on missing updates. Duplicates are harmless (rule 1).
   - If that diff is over `maxUpdateBytes`, the editor doesn't try to split it. It keeps the local copy, tells the user, and offers export.
   - Wrappers that keep a local copy (@molat/offline) keep the full state this needs.
9. **Synced.** The editor shows "synced" when the channel is `online`, every local update's `send` has resolved, and `loadSince` has caught up since the last connect.
10. **Compaction (optional, with safeguards).** Without it, the update log only grows. **A backend that can decode Yjs should compact on its own side instead** and leave `compact` out. molat-server does this.

    When the editor compacts:
    - It builds `merged` from **one** `loadSince(null)`, and passes the cursor that call returned as `upTo`.
    - The backend requires **edit access**, and rejects with `forbidden` otherwise.
    - The backend checks that `upTo` is a cursor it issued for this document's current incarnation, and not beyond its current position. Otherwise it rejects with `invalid`.
    - In one atomic step, the backend replaces exactly the updates `upTo` covers with `merged`, and keeps every update `upTo` doesn't cover.
    - The backend **should keep the replaced updates for a recovery window**, `replacedUpdateRetentionMs` (7 days), so a bad compaction can be undone.
    - Cursors from before `upTo` stay valid, and `loadSince` with one may return the merged update.
11. **Read-only.** When this identity may only read, set `status.isReadOnly`, so the editor shows read-only before anyone tries to type. `send` and `compact` reject with `forbidden`.
12. **Errors** reject `send`, `loadSince` and `compact`, and appear in `status.error`. The kinds are `unauthorized`, `forbidden`, `too-large`, `rate-limited`, `unavailable`, `offline` and `invalid`; see [errors](errors.md). The channel reconnects by itself after `offline` and `unavailable`.
13. **Timeouts.** Every promise settles. The editor also gives each call `defaultTimeoutMs` (10 s) and treats a timeout as `offline`.
14. **Limits are yours.** Pick the largest update, the largest document and the rates you accept, and state the update limit (rule 6). Past them, reject with `too-large` or `rate-limited`. The bytes and the cursors are untrusted input: cap the size of the bytes before storing or relaying them, and parse cursors before using them.

## A table-plus-pub/sub shape that fits

- **Storage:**
  - `documents(id, incarnation uuid, seq bigint)`, where `incarnation` is new when the row is created, and new again on a restore;
  - `updates(document_id, seq, bytes)`;
  - for the recovery window, `replaced_updates(document_id, seq, bytes, replaced_at)`.
- **Cursor:** `<incarnation>:<seq>`.
  - To read one, split it at the `:` and check that the incarnation equals the document's current one.
  - Check that `seq` is a decimal integer of at most 15 digits and no greater than `documents.seq`.
  - Otherwise reject with `invalid`. Never put the client's string into SQL unparsed.
- **`send`:** in one transaction:
  - take the next `seq` from the document's row, which the transaction locks (`update documents set seq = seq + 1 where id = $1 returning seq, incarnation`);
  - insert the update.

  The lock makes writers to one document commit in `seq` order, so no cursor can skip a row; a global sequence or identity column doesn't do this. Resolve after the commit, then publish the bytes, without a cursor, to the document's channel.
- **`loadSince(c)`:** parse `c` as above, then `select seq, bytes from updates where document_id = $1 and seq > $2 order by seq`. The new cursor is `<incarnation>:<last seq returned>`, or `c` if nothing came back. `null` means `seq > 0`.
- **`subscribe`:** listen on the document's channel. Deliver the bytes only.
- **`compact(merged, upTo)`:** check edit access and parse `upTo` as above. Then, in one transaction that locks the document's row:
  - move the rows with `seq <= upTo` to `replaced_updates`;
  - insert `merged` at `seq = upTo`.

  A scheduled job deletes `replaced_updates` rows older than 7 days.

## Restoring a backup, and undoing a compaction

Both are done by whoever runs the backend, and both follow the same steps:

1. Put the stored updates back: restore the database from the backup, or move a compaction's rows back from `replaced_updates` (deleting the merged row).
2. **Start a new incarnation** for every document you touched: a new `incarnation` in its row. Do it before the backend serves traffic again after a restore, and in the same transaction that undoes a compaction, so no client is ever served the old rows under the old incarnation.
3. Every connected editor's next `loadSince` then gets `invalid`. Each editor loads from `null` and sends its own state's diff (restore recovery, rule 8), which restores edits made after the backup.

Without step 2, a client whose cursor is past the restored rows would never fetch them, and edits lost by the restore would stay lost.

## Molat's own server

`@molat/backend-molat` maps this contract onto molat-server's WebSocket protocol, with one connection per open document shared by its update and presence channels:

- the token is offered as the `molat.token.<token>` subprotocol, next to `molat`, never in the URL;
- the cursor is the document id plus the state vector of everything `loadSince` returned. On each connect the server sends its own state vector. A cursor ahead of it names updates the server no longer has (after a restore, or after losing acknowledged updates), so `loadSince` rejects it with `invalid` and the editor runs restore recovery;
- `loadSince` is a sync step 1 / step 2 exchange;
- `send` is one sync update message, acknowledged by the server's answer to the step 1 that follows it. The adapter never merges sends, and never answers the server's step 1 with a merged diff;
- compaction happens on the server, so the adapter leaves `compact` out;
- it states `maxUpdateBytes` as the server's message cap (`MOLAT_MAX_MESSAGE_BYTES`, 1 MiB by default) minus 7 bytes of sync framing. It refuses a bigger update before sending it, and reports close code 1009 as `too-large`, 4401 as `unauthorized`, 4403 as `forbidden`, 4400 as `invalid` and 1011 as `unavailable`;
- presence peers carry the actor molat-server stamped from its own check of the token, so they are verified.

**Durability:** molat-server answers a step 1 from a client that has sent updates only once those updates are stored in Postgres (a reply to a client that has sent nothing since it connected, or whose updates are all stored, is immediate; a client that sends any update message, even an empty step 2, may wait one write while other editors' updates are stored). An update that depends on content the server doesn't have yet (a gap or a missing dependency) is stored as sent, and confirmed once stored. A confirmation can take one store write longer than a reply from memory, and a client that leaves more than 1024 earlier requests unanswered while its edits wait for storage is closed with 4429.

**When a change can't be stored:** molat-server closes the sender with 4400 (`change can't be stored`) when an update holds something it could not write out again, such as a value nested deeper than 100 levels, or something that can never be applied, such as content that builds on itself. It does the same (`change conflicts with the document`) when an update uses an id the document already has for other content, or puts it somewhere else. Nothing of these updates is applied. If the open document still gets ahead of what can be stored, the server closes every editor of it with 1011 (`document reloading`), writes the updates it already has, and loads the document from storage for the next connection. Editors keep the edits the server had not confirmed and send them again when they reconnect. Only the sender of the update that could not be applied is closed with 4400; if the cause is an update that was waiting, nobody is.

**Updates that arrive early:** an update that builds on content the server doesn't have yet is stored in a row of its own and confirmed. A room holds up to 256 of them; past that, the sender of the next one is closed with 4429 and nothing of what has to wait is confirmed. It is applied, and sent to every editor, once what it waits for arrives. If by then another update has used its ids for other content, it stays out of the document; its row stays in the store and the server logs `stored-data.update_set_aside`.

**Stored rows that can't be used:** a document opens without a stored update that can't be read or applied. The row stays in the store, and is logged (`stored-data.update_set_aside`) and counted (`molat_stored_updates_set_aside_total`). Both kinds count towards the 256 a room holds. A server store of your own needs nothing for this: its snapshots are given the updates that still wait, and a document with an update that can't be used gets no new snapshot (`snapshot.skipped` in the log), so its rows add up until an operator removes that row. With the optional `compactExcept` it gets snapshots again.
