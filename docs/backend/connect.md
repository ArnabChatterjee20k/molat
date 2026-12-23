# Connect a backend to the editor

`connectBackend` puts a [`Backend`](README.md) behind `<molat-editor>`. It opens the document, shows it, and sends or saves every edit.

```html
<molat-toolbar></molat-toolbar>
<molat-editor></molat-editor>
```

```ts
import "@molat/elements";
import "@molat/elements/styles.css";
import { createMolatBackend } from "@molat/backend-molat"; // or a Backend of your own
import { connectBackend } from "@molat/sync/backend";

const backend = createMolatBackend({ url: "wss://collab.example.com", identity: { actor: { kind: "user", id: user.id }, token: fetchMolatToken } });
const opened = await connectBackend(backend, "my-document", document.querySelector("molat-editor")!);
document.querySelector("molat-toolbar")!.controller = opened.editor;
```

To try it with no server at all, use `import type { Backend } from "@molat/backend"` and `const backend: Backend = { identity: { actor: { kind: "user", id: "me" } } }`: the document is then kept in this browser.

## What it does with your backend

| The backend has | `opened.kind` | What happens |
|---|---|---|
| `updates`, and maybe `presence` | `"realtime"` | Realtime editing, undo of your own edits only, everyone's caret and selection drawn in the text, and a copy in the browser, so edits made offline are sent later. |
| `documents` only | `"saved"` | Loads the document, saves it a second after each edit, retries, and never overwrites someone else's version. |
| neither | `"local"` | Keeps the document in this browser, in step between its tabs. |

With each of them:

- **Read-only.** `<molat-editor>` is read-only while the backend takes no edits from this user, also when that changes while the document is open. Afterwards `readOnly` is what your page had set. `opened.isReadOnly` says it too.
- **Images** are uploaded to `backend.assets`, if it has one.
- **Other parts of the page** (the toolbar, the menus, the panels) take `opened.editor` as their `controller`. Comments, suggestion details, link previews and AI are not connected by this call.
- **A new document** starts as an empty paragraph. Pass `{ starter }` for other content, and give its blocks fixed ids: two people who open a new document at the same moment then get it once, not twice.
- **It rejects** with the backend's [`BackendError`](errors.md) when the document can't be opened, and leaves the element as it was. Offer to try again, or to sign in. In realtime, a document this browser has a copy of opens offline.
- **Closing.** `await opened.close()` before you leave the document inside your app. It keeps or saves the last edit and empties the element.
- **Another document in the same element.** Close the first, then call `connectBackend` again. If two calls overlap, the element shows the document asked for last.

In React, open it in an effect:

```tsx
useEffect(() => {
  const opening = connectBackend(backend, documentId, ref.current!);
  opening.catch(showError);
  return () => void opening.then((opened) => opened.close(), () => {});
}, [backend, documentId]);
```

## Realtime

```ts
if (opened.kind === "realtime") {
  document.querySelector("molat-sync-status")!.provider = opened; // "Synced", "Offline", …
  opened.onChange(() => showPeople(opened.peers)); // [{ peerId, name, color, caret: { blockId, offset } | null, selection }]
}
```

- **Lost access.** Over SSE the server states the access only when it connects, so until then a refused edit shows as `opened.error` with the code `read-only`. Edits made after that wait in this browser, and are sent if the access comes back.
- **Carets and selections** of the others are drawn in `<molat-editor>`, in each person's colour. Their name shows when they move or type, and under the mouse. It needs `@molat/elements/styles.css`. Someone who selects more blocks than fit in a presence state (`maxPresenceStateBytes`) is in the list without a caret.
- **Sign-out.** The copy stays in IndexedDB, in a database per user (`molat-user-<actor id>`). After `close()`, delete it with `clearLocalCopy({ documentId }, { databaseName })` from `@molat/offline`, or the edits stay readable on that computer. It refuses with `pending-changes` while there are edits the backend doesn't have: ask the user, then pass `force: true` to lose them.
- **Trust.** The backend relays bytes it doesn't read, so people who may edit a document trust each other's clients. A server that can run JavaScript should check each update with `isSafePeerUpdate` from `@molat/sync` before it stores it.

## Save and load only

```ts
if (opened.kind === "saved") {
  opened.onChange(() => {
    showStatus(opened.status); // "saved", "unsaved", "waiting" (tries again by itself) or "stopped" (see `error`)
    if (opened.conflict) askWhichVersion(opened.conflict.draftId);
  });
  addEventListener("beforeunload", (event) => {
    if (opened.status !== "saved") event.preventDefault();
  });
}
```

`close()` tries to save what isn't saved yet. If that fails the edits are lost, so to ask the user first:

```ts
await opened.save();
if (opened.status === "saved" || (await askToLoseEdits(opened.error))) await opened.close();
```

When someone else saved first, their version stays, and this one is kept as a new document (`draftId`) that further edits go to. Let the user choose: open the document again to see theirs, or call `opened.replaceTheirs()`. A store without `create` can't keep a draft (`draftId` is null), so the version is only in the page until the user chooses.

## No server

Everyone who uses this browser profile sees the same document. `opened.error` is set when the browser can't keep it, for example when it has no room left.

## Without `<molat-editor>`

`openCollaborative`, `openSaved` and `openLocal`, from the same import, open a document one way each and give you its `editor`. Show it as you like, and make it read-only from `isReadOnly`, also when `onChange` says that changed. To draw the others' carets, set `peers` of a `<molat-editor>` to the document's `peers`, on `onChange` and when the editor changes.

A whole page built on `connectBackend` is in [`examples/backends/editor`](../../examples/backends/editor/README.md).
