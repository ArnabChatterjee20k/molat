# Backends: what the editor needs, and how to provide it

The editor defines what it needs from a backend as a few small contracts, in the types-only package `@molat/backend`. You pick how to provide them:

- **Use Molat's server** (`molat-server`, over WebSocket) through the `@molat/backend-molat` adapter.
- **Keep documents as Markdown in Git** (a working tree, an Obsidian vault, or a GitHub repository) with `@molat/backend-git`: see [Use a Git repo or an Obsidian vault](../git-repo-or-obsidian-vault.md), and [a whole page on a GitHub repository](../../examples/backends/github/README.md).
- **Bring your own:** Appwrite, Supabase, Firebase, Pusher or Ably, a plain JSON REST API, your own service in any language, or nothing at all.

Every contract is optional except `identity`. The editor turns off what you leave out.

```ts
import type { Backend } from "@molat/backend";

const backend: Backend = {
  identity: { actor: { kind: "user", id: user.id }, name: user.name, token: () => fetchMolatToken() },
  documents,                                  // optional: load and save whole documents (JSON)
  updates: (documentId) => openUpdates(documentId),    // optional: realtime collaboration
  presence: (documentId) => openPresence(documentId),  // optional: who's here, and their cursors
  // comments, suggestionDetails, assets, unfurl, ai: optional too
};
```

## Choosing what to implement

| You want | Provide | What your backend does |
|---|---|---|
| Local only, no server | `identity` | Nothing. @molat/offline keeps the document in the browser. |
| Save and load, no realtime | `identity`, `documents` | Stores one JSON document per id, with a version for conflicts. A REST endpoint, a database row or a file is enough. |
| Realtime collaboration | `identity`, `updates`, `presence` | Stores and relays opaque bytes, and broadcasts small JSON presence states. No CRDT code on the server: clients merge. |
| Comments, suggestion details, uploads, link previews, AI | `comments`, `suggestionDetails`, `assets`, `unfurl`, `ai` | Each is its own small contract; add the ones you need. |

When `updates` is present, the editor loads and saves content through it, and `documents` is not used for content.

Then connect it to `<molat-editor>`. [Connect a backend to the editor](connect.md) covers each of the first three rows:

```ts
const opened = await connectBackend(backend, "my-document", document.querySelector("molat-editor")!);
```

## The contracts

- [Identity](identity.md): who the local user or agent is.
- [DocumentStore](document-store.md): load and save whole documents as JSON.
- [UpdateChannel](update-channel.md): realtime updates as opaque bytes, with "saved" acknowledgements and catch-up.
- [PresenceChannel](presence-channel.md): plain JSON presence with timeouts.
- [Optional stores](optional-stores.md): comments and suggestion details (experimental), assets, link previews, AI.
- [Errors](errors.md): the error kinds the editor understands, and what it does on each.

The TypeScript doc comments in `packages/backend/src` say the same as these pages. If they ever disagree, that's a bug: report it.

## Checking an adapter

[`@molat/backend-conformance`](../../packages/backend-conformance/README.md) runs every rule in these pages as a Vitest test against your adapter. It covers which roles and hooks to provide, which rules a hosted backend has to skip, and how to set timeouts for a backend over the network.

For a demo, a prototype or a test there is a backend that keeps every rule and needs no server: `createMemoryBackend()` from `@molat/backend/memory`. `createMemoryBackend().backend(identity)` gives you documents, updates, presence, comments and suggestion details. It forgets everything when the page or process ends.

## Numbers the editor uses

| Name | Value | Meaning |
|---|---|---|
| `defaultTimeoutMs` | 10000 | The editor treats a backend call that takes longer as `offline`. |
| `presenceTiming.republishMs` | 15000 | A present peer publishes at least this often. |
| `presenceTiming.staleAfterMs` | 30000 | A peer not heard from for this long is dropped. |
| `maxPresenceStateBytes` | 4096 | Largest presence state, as UTF-8 JSON. |
| `defaultMaxUpdateBytes` | 524288 | The update limit the editor assumes before it has learned the backend's (512 KiB: under molat-server's 1 MiB message cap with framing, and under a 1 MiB storage cap after base64). |
| `replacedUpdateRetentionMs` | 604800000 | How long a backend should keep updates that a compaction replaced (7 days), so a bad compaction can be undone. |

## What these contracts don't decide

- **Storage.** Store bytes and JSON however you like: rows, objects, files, one table or many.
- **Scaling, regions and hosting.**
- **Authentication.** Your backend checks credentials its own way; `Identity.token()` hands the editor whatever your backend needs.

What they do decide is the behaviour the editor relies on: delivery and ordering, what "saved" and "synced" mean, reconnect and catch-up, timeouts, and the error kinds.
