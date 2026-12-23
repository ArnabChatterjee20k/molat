# Example: from a backend to the editor

The other examples end with a `backend` object. This one puts it behind `<molat-editor>`. `<molat-editor>` takes an editor, not a backend, so copy the file you need from `src/` into your app.

| You have | Use | What it does |
|---|---|---|
| `updates`, and maybe `presence` ([REST + SSE](../rest-sse/README.md), [Appwrite](../appwrite/README.md), [molat-server](../../../packages/backend-molat/src/backend.ts)) | `openCollaborative` | Realtime editing, undo of your own edits only, everyone's caret position, and a copy in the browser, so edits made offline are sent later |
| `documents` only ([plain REST](../rest/README.md)) | `openSaved` | Loads the document, saves it a second after each edit, retries, and never overwrites someone else's version |
| no server | `openLocal` | Keeps the document in this browser, in step between its tabs |

## Realtime

```ts
import "@molat/elements";
import { openCollaborative } from "@molat/example-backend-editor";
import { renderReadOnly } from "@molat/view";

// `starter` is what a new document begins with. Give its blocks fixed ids: two people who open a new document at the
// same moment then get it once, not twice.
const starter = { blocks: [{ id: "start", type: "paragraph", content: [] }] };

const opened = await openCollaborative(backend, "my-document", { starter });

if (opened.isReadOnly) {
  const view = renderReadOnly(document.querySelector("#read-only"));
  view.update(opened.editor.doc.blocks);
  opened.editor.subscribe(() => view.update(opened.editor.doc.blocks));
} else {
  document.querySelector("molat-editor").controller = opened.editor;
  document.querySelector("molat-toolbar").controller = opened.editor;
}
document.querySelector("molat-sync-status").provider = opened;
opened.onChange(() => showPeople(opened.peers)); // [{ peerId, name, color, caret: { blockId, offset } | null }]
```

- **Opening** rejects with the backend's `BackendError` when the document can't be loaded and this browser has no copy of it: offer to try again, or to sign in. With a copy, it opens offline.
- **Closing:** `await opened.close()` before you navigate away inside your app. It resolves once the last edit is in the browser's copy.
- **Access can change while the document is open.** Check `opened.isReadOnly` in `onChange`, and `opened.error`: over SSE the server states the access only when it connects, so until then a refused edit shows as the error `read-only`. Edits made after that wait in this browser, and are sent if the access comes back.
- **Carets** come as positions. Drawing them over the text is up to your app: `view.rectOf(...)` of `<molat-editor>` gives the place.
- **Sign-out:** the copy stays in IndexedDB, in a database per user (`molat-user-<actor id>`). After `close()`, delete it with `clearLocalCopy({ documentId }, { databaseName })` from `@molat/offline`, or the edits stay readable on that computer. It refuses with `pending-changes` while there are edits the backend doesn't have: ask the user, then pass `force: true` to lose them.
- The backend relays bytes it doesn't read, so people who may edit a document trust each other's clients. A server that can run JavaScript should check each update with `isSafePeerUpdate` from `@molat/sync` before it stores it.

## Save and load only

```ts
import { openSaved } from "@molat/example-backend-editor";

const opened = await openSaved(backend, "my-document", { starter });
document.querySelector("molat-editor").controller = opened.editor; // with `isReadOnly`, as above

opened.onChange(() => {
  showStatus(opened.status); // "saved", "unsaved", "waiting" (tries again by itself) or "stopped" (see `error`)
  if (opened.conflict) askWhichVersion(opened.conflict.draftId);
});
addEventListener("beforeunload", (event) => {
  if (opened.status !== "saved") event.preventDefault();
});

// Before you show another document inside your app:
await opened.save();
if (opened.status === "saved" || (await askToLoseEdits(opened.error))) opened.close();
```

When someone else saved first, their version stays, and this one is kept as a new document (`draftId`) that further edits go to. Let the user choose: open the document again to see theirs, or call `opened.replaceTheirs()`. A store without `create` can't keep a draft (`draftId` is null), so the version is only in the page until the user chooses.

## No server

```ts
import { openLocal } from "@molat/example-backend-editor";

const opened = await openLocal(identity, "my-document", { starter });
document.querySelector("molat-editor").controller = opened.editor;
```

Everyone who uses this browser profile sees the same document. `opened.error` is set when the browser can't keep the document, for example when it has no room left.

## Try it, and the tests

`apps/playground/src/backends.ts` is a whole page on all four. For the one without a server, run `npm run dev -w @molat/playground` and open `http://localhost:5199/backends.html`.

- `apps/playground/e2e/backends.spec.ts` runs that page in Chromium: two people in one document on REST + SSE, on the Appwrite mock and on molat-server, save and load on plain REST, and two tabs with no server.
- `npx vitest run examples/backends/editor` covers what a browser can't easily reach, such as a backend restored from a backup or a save whose answer was lost.
