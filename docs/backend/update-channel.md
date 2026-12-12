# UpdateChannel: realtime collaboration as opaque bytes

Realtime collaboration for one document. Clients merge updates themselves with a CRDT, so your backend only **stores and relays bytes**: it runs no CRDT code and never reads the updates. Any storage plus any pub/sub fits: a database table plus Appwrite or Supabase Realtime, Firebase, Pusher or Ably, a WebSocket, or Server-Sent Events plus POST. Updates may travel as base64 in JSON.

```ts
interface UpdateChannel {
  readonly status: ChannelStatus;   // { state: "connecting" | "online" | "offline" | "closed", isReadOnly?, error? }
  onStatus(listener: (status: ChannelStatus) => void): Unsubscribe;
  send(update: Uint8Array): Promise<void>;                            // resolves once saved
  subscribe(listener: (updates: readonly Uint8Array[], cursor?: string) => void): Unsubscribe;
  loadSince(cursor: string | null): Promise<{ updates: readonly Uint8Array[]; cursor: string }>;
  compact?(merged: Uint8Array, upTo: string): Promise<void>;          // optional
  close(): void;
}
```

The editor gets one channel per open document from `Backend.updates(documentId)`, and closes it when the document closes.

## Rules

1. **Delivery is at least once, in any order.** Applying an update twice, or updates in a different order, gives the same document. So a backend may redeliver, and may deliver in any order.
2. **No idempotency key.** Updates don't carry ids, because duplicates are harmless. A backend that wants to drop duplicate rows can compare the bytes or a hash of them.
3. **Echo is optional.** A client may or may not get its own updates back.
4. **Saved.** When `send` resolves, the update is **durably stored**:
   - every later `loadSince(c)` returns it (or a compaction that includes it), unless `c` already covers it (rule 6);
   - it survives a restart or crash of the backend.

   Resolving earlier, for example once the update is only in memory or only published to pub/sub, breaks this rule. The editor uses "saved" to tell users their work is safe, and @molat/offline uses it to decide what it may delete locally.
5. **A rejected `send`** may or may not have been stored. The editor sends the update again later, which is safe (rule 1).
6. **Catch-up.** On every connect and reconnect, the editor **subscribes first, then calls `loadSince(lastCursor)`**, so no update falls into the gap between the two. Duplicates from the overlap are harmless.
   - A cursor is an opaque string made only by the backend (a sequence number, a timestamp plus id, a stream offset). It stands for a set of stored updates, the ones it **covers**, and never moves backwards.
   - `loadSince(null)` returns everything. `loadSince(c)` returns every stored update that `c` doesn't cover, and may also return some it does.
   - **A cursor never covers an update the caller doesn't have** (received, or sent itself). The cursor `loadSince` returns covers only updates it returned, or that `c` already covered. Watch out for sequence numbers that commit out of order: if update 11 commits before update 10, a cursor "up to 11" handed out in between would skip 10 for good. See the storage shape below for one way to avoid it.
7. **Live cursors.** `subscribe` may pass a cursor with a batch, but only if `loadSince(thatCursor)` would return every stored update not yet delivered on this subscription. A backend whose live stream can skip updates (most pub/sub can, during a reconnect) leaves the cursor out, and the editor keeps the one from its last `loadSince`.
8. **Synced.** The editor shows "synced" when the channel is `online`, every local update's `send` has resolved, and `loadSince` has caught up since the last connect.
9. **Compaction (optional).** Without it, the update log only grows. With it, the editor sends one update that merges everything up to cursor `upTo`.
   - The backend replaces exactly the updates covered by `upTo` with `merged`, in one atomic step, and keeps every update `upTo` doesn't cover.
   - Cursors from before `upTo` stay valid, and `loadSince` with one may return the merged update.
10. **Read-only.** When this identity may only read, set `status.isReadOnly`, so the editor shows read-only before anyone tries to type. `send` rejects with `forbidden`.
11. **Errors** reject `send` and `loadSince`, and appear in `status.error`. The kinds are `unauthorized`, `forbidden`, `too-large` (an update or the document is over a limit), `rate-limited`, `unavailable`, `offline` and `invalid`; see [errors](errors.md). The channel reconnects by itself after `offline` and `unavailable`.
12. **Timeouts.** Every promise settles. The editor also gives each call `defaultTimeoutMs` (10 s) and treats a timeout as `offline`.
13. **Limits are yours.** Pick the largest update, the largest document and the rates you accept. Past them, reject with `too-large` or `rate-limited`. The bytes are untrusted input: cap their size before storing or relaying them.

## A table-plus-pub/sub shape that fits

- **Storage:** a table `updates(document_id, seq, bytes)`, where `seq` is increasing per document.
- **`send`:** in one transaction, take the next `seq` for the document from a counter row that the transaction locks (`update documents set seq = seq + 1 where id = $1 returning seq`), then insert the update. The lock makes writers to one document commit in `seq` order, so no cursor can skip a row. A global sequence or identity column doesn't do this. Resolve after the commit, then publish `{ seq, bytes }` to the document's channel.
- **`loadSince(c)`:** `select … where document_id = $1 and seq > $c order by seq`. The new cursor is the last `seq` returned, or `c` if nothing came back.
- **`subscribe`:** listen on the document's channel. Pass `seq` as the cursor only if your pub/sub can't skip messages.
- **`compact(merged, upTo)`:** in one transaction, delete rows with `seq <= upTo` and insert `merged` at `seq = upTo`.

## Molat's own server

The `@molat/backend-molat` adapter (coming later in #104) maps this contract onto molat-server's WebSocket protocol:

- the cursor is the encoded state vector of everything delivered;
- `loadSince` is a sync-step-1 / step-2 exchange;
- `send` is acknowledged by the server's answer to the next sync step 1.

**Known gap:** today molat-server answers once an update is applied in memory, and writes it to Postgres shortly after (within `MOLAT_FLUSH_INTERVAL_MS`, 200 ms by default). Until issue #106 is fixed, a server crash in that window can lose an update the client was told was saved. The contract keeps the strict meaning of "saved"; the server is being changed to meet it.
