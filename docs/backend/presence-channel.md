# PresenceChannel: who's here, and where their cursor is

Plain JSON presence, with no Yjs awareness required. Any broadcast with a timeout fits: Appwrite or Supabase Realtime, Liveblocks-style rooms, a WebSocket, BroadcastChannel between tabs, or polling.

```ts
type PresenceState = { readonly [key: string]: JsonValue };   // selection, cursor, colour...

interface PresencePeer {
  readonly peerId: string;       // one per connection or tab
  readonly actor: Actor;
  readonly isVerified: boolean;  // true only when the backend set actor, displayName and color from its own auth
  readonly displayName?: string; // from the backend's own record of this actor
  readonly color?: string;       // from the backend's own record, if it keeps one
  readonly state: PresenceState;
  readonly updatedAt: number;    // epoch ms
}

interface PresenceChannel {
  publish(state: PresenceState | null): Promise<void>;   // null: leave; rejects with too-large over the cap
  subscribe(listener: (peers: readonly PresencePeer[]) => void): Unsubscribe;
  close(): void;
}
```

What goes inside the state is the editor's business: the selection, encoded so it follows edits, and the Yjs client id it writes under, which tells the others who made a change (only for verified peers). Your backend relays it without reading it. **Everything in `state` is unverified**, including any name or actor in it.

## Rules

1. **Latest wins.** Each peer has one state, and a newer `publish` replaces the older one. Publishes may be coalesced, so only the latest state is sure to arrive.
2. **Identity.** The channel publishes as `Backend.identity`.
   - A backend that checks credentials **must** set each peer's `actor` from its own check, never from what the client sent, and mark it `isVerified: true`.
   - It also supplies `displayName` (and `color`, if it keeps one) from its own record of that actor.
   - For a verified peer, the editor shows only `displayName` (or `actor.id`), never a name taken from `state`. Otherwise a reader could appear, verified, under someone else's name.
   - Without such a check (for example BroadcastChannel between tabs), the peer is `isVerified: false`. The editor may then show a name from `state`, visibly marked as unverified.
3. **Leaving.** `publish(null)` and `close()` remove this peer for everyone, promptly.
4. **Timeouts.** While present, the channel re-publishes at least every **15 s** (`presenceTiming.republishMs`), even with nothing new. A peer not heard from for **30 s** (`presenceTiming.staleAfterMs`) is dropped, so a crashed tab disappears.
5. **The local peer** is never in the list that `subscribe` reports.
6. **Full lists.** `subscribe` reports the full list of other peers each time it changes, not a diff.
7. **Size.** A state is at most **4096 bytes** of UTF-8 JSON (`maxPresenceStateBytes`).
   - `publish` rejects a larger one with `too-large`, and the backend never relays it.
   - The editor then sends less: its cursor without the selection detail.
   - `publish` resolves once the state is handed to the backend, not when others see it.
8. **Untrusted input.** Other peers' states come from other clients. The editor validates every field it reads, and a backend that inspects them should too.
9. **Read access is enough** to publish presence.
