# @molat/backend-conformance

This kit checks that your backend adapter keeps the rules in [`docs/backend/`](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/README.md). Each rule becomes one Vitest test. The tests run in process against your adapter, which talks to your backend the way the editor would. The kit makes no network calls of its own.

The backend the kit is checked against is `createMemoryBackend` from `@molat/backend/memory`: every contract in memory, keeping every rule. Use it as a worked example, or as a stand-in backend in a demo or in your own tests.

## For coding agents

The package carries a skill, [`skills/molat-backend-adapter/SKILL.md`](skills/molat-backend-adapter/SKILL.md), that tells a coding agent how to find out what a backend is, write the adapter, and run this kit until it passes. Point your agent at it, or copy it into your agent's skills folder.

## Run it

```ts
// my-backend.conformance.test.ts
import { describeDocumentStore, describePresenceChannel, describeUpdateChannel } from "@molat/backend-conformance";
// For uploads: describeAssetStore. For the optional (experimental) stores: describeCommentStore, describeSuggestionDetailsStore

describeUpdateChannel("my backend", {
  open: (documentId, role) => backendFor(role).updates!(documentId),
  roles: ["reader", "outsider", "signed-out"], // the roles your test setup can sign in as
  maxUpdateBytes: 512 * 1024, // the limit your backend enforces, if any
});
describePresenceChannel("my backend", {
  open: (documentId, actor, role) => backendFor(role ?? "editor", actor).presence!(documentId),
  roles: ["reader"],
  isIdentityVerified: true,
});
describeDocumentStore("my backend", { open: (role) => backendFor(role).documents! });
```

If your backend has the optional comment or suggestion-details store (both experimental, see [optional stores](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/optional-stores.md)), check them the same way. They use the same roles, and the rules cover a missing thread or missing details (`null`, not an error), the size caps, and access:

```ts
describeCommentStore("my backend", { open: (role) => backendFor(role).comments!, roles: ["reader", "outsider", "signed-out"] });
describeSuggestionDetailsStore("my backend", { open: (role) => backendFor(role).suggestionDetails!, roles: ["reader", "outsider", "signed-out"] });
```

Uploads (`AssetStore`) are checked with `describeAssetStore`. It needs one more function, which reads an address back (`null` when there is no file). Pass `file` when your backend takes only certain types:

```ts
describeAssetStore("my backend", {
  open: (role) => backendFor(role).assets!,
  roles: ["reader", "outsider", "signed-out"],
  read: async (url) => {
    const response = await fetch(url);
    return response.status === 404 ? null : new Uint8Array(await response.arrayBuffer());
  },
});
```

Run it with `npx vitest run my-backend.conformance.test.ts`. The kit needs Vitest 5.

## Roles

`open` is called with the role a rule needs. Every call is a new client.

| Role | Who it is | What the rules expect |
|---|---|---|
| `editor` | signed in, may read and write | everything works |
| `reader` | signed in, may only read | `isReadOnly`; writes rejected with `forbidden` and not stored |
| `outsider` | signed in with valid credentials, but no access to this document | `forbidden`, or `not-found` if your backend hides whether a document exists; `DocumentStore.load` may return `null` instead, as it does for a 404 |
| `signed-out` | no credentials, or invalid or expired ones | `unauthorized` |

List in `roles` the ones you can make, besides `editor`. A rule about a role you don't list is skipped.

For a hosted backend, a role is usually one test account each: an editor, a reader and an outsider, signed in once before the tests run. `signed-out` is the same client with no session, or with a token you have made invalid.

## Hooks, and what a hosted backend can skip

Each hook is optional. When one is missing, the rules that need it are **skipped**, never reported as passed. The same applies when the backend lacks an optional part, such as `compact` on a channel or `create` on a store.

| Hook | What it must do | Rules that need it |
|---|---|---|
| `maxUpdateBytes` | the largest update your backend accepts | `stated-limit`, `too-big-is-too-large` |
| `restart()` | **crash** the backend and start it again: SIGKILL, or a container kill with no shutdown hooks. Anything held in memory and not yet written is lost. A graceful restart, one that flushes first, proves nothing about "saved". | `survives-restart` (both contracts) |
| `backup(documentId)` | take a backup; its `restore()` follows the restore procedure in [the update channel page](https://github.com/ArnabChatterjee20k/molat/blob/main/docs/backend/update-channel.md) (a new incarnation) | `restore-recovery`; part of `cursors-checked` and `compaction-checked` |
| `cursorBeyond(cursor)` | from a cursor `loadSince` returned, build one for the same document that is beyond the backend's current position. Only possible if your cursors have a format a test can build. | part of `cursors-checked` and `compaction-checked` |
| `drop(channel)` | end a presence client the way a crash would: no leave, no more republishing | `stale-dropped` |
| `advanceTime(ms)` | move the clocks of your channels and your backend forward | `stale-dropped`, `republishes` |
| `displayNameOf(actor)` | the display name your backend's own records give an actor | part of `identity` |

A hosted backend such as Appwrite, Supabase or Firebase usually can't crash its own server, restore a backup, or move its clock on demand. For such a backend, `survives-restart`, `restore-recovery`, `stale-dropped` and `republishes` are skipped. You then need to check those parts another way: read your provider's durability guarantee, and run the restore procedure once by hand.

## Timing

- **`timeoutMs`** (kit option, default 2000) is how long a single backend call may take. Raise it for a backend over a real network: `describeUpdateChannel(name, subject, { timeoutMs: 10_000 })`.
- **`settleMs`** (on the subject, default 150) is how long a check that something must *not* happen keeps watching. Examples are an older presence state replacing a newer one, or a channel reporting `offline` after `too-large`. Set it to about your backend's slowest relay time, around 1000 ms for a hosted backend. If it is too short, the check can pass a broken backend.

## Known gaps

If your backend breaks a rule today and the fix is tracked somewhere, declare it:

```ts
describeUpdateChannel("my backend", subject, { knownGaps: { "survives-restart": "issue #123" } });
```

That rule then runs as an expected failure. Once your backend keeps the rule, the test fails until you remove the entry. A gap entry that names no rule is an error.

A rule checks several things, so name how it fails too, with a phrase or pattern from its failure message. A different break in the same rule then still fails the test instead of hiding behind the gap:

```ts
describeUpdateChannel("my backend", subject, {
  knownGaps: { "cursors-checked": { reason: "issue #123", failsWith: /beyond the backend's current position/ } },
});
```

## Replaying a failure

The edits and delays are random, but seeded. A failure message ends with the rule and the seed, for example `(rule cursor-never-skips, seed 1)`. Pass the same seed to run the same sequence again: `{ seed: 1 }`. Pass other seeds to look for rarer failures.
