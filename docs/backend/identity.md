# Identity

Who the local user or agent is. The host app supplies it; in this mode Molat never owns sign-in.

```ts
interface Identity {
  readonly actor: Actor;          // { kind: "user" | "agent" | "system", id, model?, runId? }
  readonly name?: string;         // shown next to the cursor; defaults to actor.id
  readonly color?: string;        // cursor colour; defaults to one picked from actor.id
  token?(): Promise<string>;      // a credential for your backend
}
```

## Rules

- **`actor`** is what the editor records on changes (per-actor undo, provenance) and shows in presence.
- **`token()`** is called before every connection attempt, and once more after an `unauthorized` error, so it can return a fresh credential. Adapters never log it, and never put it in a URL that gets logged. The browser sends it as a WebSocket subprotocol (`molat.token.<token>`), so it must use only RFC 7230 token characters: letters, digits and ``!#$%&'*+-.^_`|~``. Base64url tokens and JWTs qualify; standard base64 (`/`, `=`) and spaces don't, and end in an `invalid-token` error.
- **Your backend is the authority on identity.** A backend that checks credentials sets presence identity and comment authors from its own check, not from what the client says, and marks presence peers `isVerified: true`. Without such a check (for example between browser tabs), peers are `isVerified: false`, and the editor marks them as unverified.
