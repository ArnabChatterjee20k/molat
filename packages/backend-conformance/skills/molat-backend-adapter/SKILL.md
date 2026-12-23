---
name: molat-backend-adapter
description: Connect the Molat editor to a developer's own backend. Finds what the backend is (Appwrite, Supabase, Firebase, a REST or WebSocket API, a Go or Python service, a database), picks the @molat/backend contracts it can provide, writes the adapter, and runs the @molat/backend-conformance kit until every rule that applies passes, with any rule it can't keep declared as a known gap. Use when someone asks to use Molat with their backend, write a Molat backend adapter, or make an adapter pass the conformance kit.
---

# Write a Molat backend adapter

The editor needs a few small contracts from a backend, defined in `@molat/backend`. An adapter implements them on top of the developer's backend. The conformance kit, `@molat/backend-conformance`, checks the adapter against every rule in the docs. **You're done when the kit passes**, not when the code compiles.

Links to docs and examples go to Molat's repository on GitHub, because the installed package doesn't carry them. In a checkout of that repository, open the same path from its root instead. The other links are files of the kit's package: if you read a copy of this skill somewhere else, find them in `node_modules/@molat/backend-conformance`.

Read these before writing code:

- [the backend docs](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/README.md): which contract does what;
- the page for each contract you will implement: [document-store.md](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/document-store.md), [update-channel.md](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/update-channel.md), [presence-channel.md](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/presence-channel.md), [errors.md](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/errors.md), [identity.md](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/identity.md);
- [the kit's README](../../README.md): the roles, the hooks, timing and known gaps.

## 1. Find out what the backend is

Look before you ask. Check, in this order:

1. **Dependencies.** `package.json`, `go.mod`, `requirements.txt`, `pyproject.toml`, `Gemfile`, `composer.json`. The names to look for are `appwrite`, `@supabase/supabase-js`, `firebase`, `pocketbase`, `pusher`, `ably`, `socket.io`, `ws`, a Postgres, MySQL or Mongo driver, `express`, `fastify`, `hono`, `gin`, `echo`, `fiber`, `fastapi`, `django` and `rails`.
2. **Config and environment.** `.env.example`, `docker-compose.yml`, `appwrite.json`, `supabase/config.toml`, `firebase.json`. Don't open real `.env` files or anything holding secrets.
3. **The existing API.** Route files, OpenAPI specs, GraphQL schemas, migrations. Note how sign-in works (cookie, bearer token, SDK session) and how it returns errors.

Then write down, in one short paragraph for the developer:

- what the backend is;
- how a client authenticates;
- whether it can push to clients (WebSocket, SSE, a realtime service);
- whether it can do an atomic conditional write (a unique index, `UPDATE ... WHERE version = ?`, a transaction, a row lock).

Ask the developer only what the code can't tell you, such as who may edit which documents.

## 2. Choose the contracts

| The backend can | Provide | Start from |
|---|---|---|
| store a JSON blob per id with a conditional write | `documents` (`DocumentStore`) | [`examples/backends/rest`](https://github.com/ArnabChatterjee20k/molat/tree/main/examples/backends/rest) |
| store rows and push to clients | `updates` (`UpdateChannel`), `presence` (`PresenceChannel`) | [`examples/backends/rest-sse`](https://github.com/ArnabChatterjee20k/molat/tree/main/examples/backends/rest-sse) (your own server), [`examples/backends/appwrite`](https://github.com/ArnabChatterjee20k/molat/tree/main/examples/backends/appwrite) (a hosted backend with an SDK) |
| run molat-server | `@molat/backend-molat`, no adapter needed | [`packages/backend-molat`](https://github.com/ArnabChatterjee20k/molat/tree/main/packages/backend-molat) |

`identity` is always required, and comes from the app's own sign-in. Everything else is optional: the editor turns off what is missing. Realtime collaboration needs `updates`; once `updates` is present, content no longer goes through `documents`.

Copy the closest example's structure: the adapter files, `test/conformance.test.ts`, and how its tests sign in as each role. Don't copy its storage choices if the backend has better ones.

## 3. Write the adapter

Keep each contract in its own file, one function per contract (`createXUpdateChannel(…)`), and one function that maps the backend's errors to `BackendError` kinds. The rules people most often get wrong:

- **Errors.** Every rejection is a `BackendError` (see [errors.md](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/errors.md)):
  - a network failure or a timeout is `offline`;
  - "message too big" (HTTP 413, WebSocket close 1009) is `too-large`, never `offline`;
  - expired or missing credentials are `unauthorized`;
  - valid credentials without permission are `forbidden`.

  If the backend answers both of the last two with the same status (Appwrite does), check who is signed in first. Every promise settles: put a deadline on every call.
- **Saved.** `send` and `save` resolve only once the data is durable. Being queued, in memory or published to pub/sub isn't enough.
- **Conditional writes.** `save(doc, baseVersion)` must check the version and write in one atomic step. A read followed by a write is not atomic.
- **Cursors** (`UpdateChannel`). A cursor must never skip an update. If sequence numbers can commit out of order (a global sequence, an identity column, an auto-increment), a cursor handed out in between skips the late one forever. Take the next number under a per-document lock, or claim n+1 only after seeing n, with a unique index. A cursor names the document's incarnation, and `loadSince` refuses one it didn't issue with `invalid`. Use the shape in [update-channel.md](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/update-channel.md).
- **Live updates carry no cursor.** Only `loadSince` moves the cursor. If realtime delivery can miss events (reconnects, a socket that opens late), fill the gaps from storage: see the poll in [`examples/backends/appwrite/src/update-channel.ts`](https://github.com/ArnabChatterjee20k/molat/blob/main/examples/backends/appwrite/src/update-channel.ts).
- **State the limit.** Set `limits.maxUpdateBytes` (or `status.limits`) to the real cap: the storage or transport cap, minus framing, times 3/4 if updates travel as base64. Refuse a bigger update locally with `too-large`.
- **Presence identity.** If the backend checks credentials, set each peer's `actor` from its own record of who wrote it, never from the client's state, and mark it `isVerified`. `publish` rejects a state over 4096 bytes of UTF-8 JSON with `too-large`, and the backend never relays one. Receivers check every field of a peer, and drop a bigger state if the backend can't enforce the cap itself (Appwrite can't).
- **Untrusted input.** Everything from the backend is untrusted in the adapter, and everything from clients is untrusted on the server. Cap sizes while reading, cap JSON nesting before parsing, and parse cursors with a strict pattern before they reach a query. Never build SQL or paths from client strings.
- **Credentials.** Call `identity.token()` before each connection, and once more after an `unauthorized`. Never put a token in a URL, and never log one.

## 4. Run the kit

Write `conformance.test.ts` next to the adapter:

```ts
import { describeDocumentStore, describePresenceChannel, describeUpdateChannel } from "@molat/backend-conformance";

describeUpdateChannel("my backend", {
  open: (documentId, role) => createMyUpdateChannel(clientSignedInAs(role), documentId),
  roles: ["reader", "outsider", "signed-out"], // every role your test setup can sign in as
  maxUpdateBytes: 512 * 1024,                   // the limit the backend enforces
  // restart, backup, cursorBeyond: only when they are real (see below)
  // settleMs: on the subject too, for a backend over a network (see below)
}, { timeoutMs: 5000 });                        // kit options: timeoutMs, seed, knownGaps
```

- **Optional stores.** If the adapter has the comment or suggestion details store (both experimental, rules in [optional stores](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/optional-stores.md)), check them the same way with `describeCommentStore` and `describeSuggestionDetailsStore`. Their subject needs only `open: (role) => store` and `roles`.
- **Roles.** Make one test account each for `reader` (read only) and `outsider` (signed in, no access). `signed-out` is a client with no or invalid credentials. A role you don't list is skipped, so list every role you can make.
- **Hooks are real or absent.**
  - `restart` must crash the backend: SIGKILL a process, or kill a container with no shutdown hooks. A graceful restart proves nothing about "saved", so pass none rather than a fake one.
  - `backup` must follow the restore procedure in [update-channel.md](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/update-channel.md).
  - A hosted backend usually has neither. The kit then skips those rules, and you check them by hand (step 5).
- **Over a network**, raise `timeoutMs` (a kit option) and set `settleMs` on the subject, not in the kit options, to about the slowest relay time: around 1000 ms for a hosted backend. A `settleMs` in the kit options is ignored without an error, and the default 150 ms can pass a broken backend.
- **A backend you can't run in CI** (a hosted service) can be mocked at the HTTP level, so the adapter still runs through the real SDK. Write the mock from the provider's API reference, not from what the adapter happens to send, and say in the README that it is a mock. See [`examples/backends/appwrite/test/mock-appwrite.ts`](https://github.com/ArnabChatterjee20k/molat/blob/main/examples/backends/appwrite/test/mock-appwrite.ts).

Run it with `npx vitest run path/to/conformance.test.ts`, then loop:

1. Read the first failure. Its message names the rule and the seed, for example `(rule cursor-never-skips, seed 1)`.
2. Read that rule in the docs and in the `*-rules.ts` files of [the kit's source](../../src), and find why the adapter or the backend breaks it. Reproduce it with the same seed.
3. Fix the adapter or the backend. **Never** change the kit, loosen a rule, or catch the failure in the test.
4. Run again, and repeat until every rule that applies passes.
5. Run a few other seeds (`{ seed: 2 }`, `{ seed: 3 }`) to look for rarer failures.

Then check that the kit can fail. Break one thing on purpose, such as removing the version check from the save, and see the matching rule fail. Put it back afterwards.

## 5. Declare what you can't keep

If the backend can't keep a rule today, and the fix is tracked somewhere, declare it, with where it is tracked:

```ts
describeUpdateChannel("my backend", subject, {
  knownGaps: {
    "survives-restart": "server writes after answering; issue #123",
    "cursors-checked": { reason: "no failover check yet; issue #124", failsWith: /beyond the backend's current position/ },
  },
});
```

That rule then runs as an expected failure. Once the backend keeps it, the test fails until the entry is removed. Prefer the `{ reason, failsWith }` form when you know how the rule fails: `failsWith` (a phrase or pattern matched against the rule's failure message) keeps a different break in the same rule from hiding behind the gap. With only a reason, any failure of that rule counts as the expected one.

Skipped rules aren't passed. List them for the developer, with how to check each one by hand:

- read the provider's durability guarantee for `survives-restart`;
- rehearse a restore with a new incarnation for `restore-recovery`;
- check expiry and re-publishing for the presence timing rules.

## 6. Hand back

Tell the developer:

- which contracts the adapter provides, and how to plug it in (`const backend: Backend = { identity, updates: …, presence: … }`), and to connect it to `<molat-editor>` with `connectBackend` from `@molat/sync/backend` ([connect.md](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/connect.md));
- the kit's result: rules passed, rules skipped and why, known gaps with their issues;
- setup the backend needs (tables, indexes, permissions, environment variables), as a README next to the adapter;
- anything you assumed instead of asking.
