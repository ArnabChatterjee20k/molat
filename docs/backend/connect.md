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
import { connectBackend, type DocumentError } from "@molat/sync/backend";

const backend = createMolatBackend({ url: "wss://collab.example.com", identity: { actor: { kind: "user", id: user.id }, token: fetchMolatToken } });
const opened = await connectBackend(backend, "my-document", document.querySelector("molat-editor")!);
document.querySelector("molat-toolbar")!.controller = opened.editor;

// Before your app shows something else:
await opened.close().catch((error: DocumentError) => {
  if (!error.isKeptInBrowser) warnThatEditsAreLost(error.code);
});
```

To try it with no server at all, use `import type { Backend } from "@molat/backend"` and `const backend: Backend = { identity: { actor: { kind: "user", id: "me" } } }`: the document is then kept in this browser.

## What it does with your backend

| The backend has | `opened.kind` | What happens |
|---|---|---|
| `updates`, and maybe `presence` | `"realtime"` | Realtime editing, undo of your own edits only, everyone's caret and selection drawn in the text, and a copy in the browser, so edits made offline are sent later. |
| `documents` only | `"saved"` | Loads the document, saves it a second after each edit, retries, and never overwrites someone else's version. Edits that aren't saved yet survive a reload or a crash. |
| neither | `"local"` | Keeps the document in this browser, in step between its tabs. |

With each of them:

- **Read-only.** Nobody can type while the backend takes no edits from them (`opened.isReadOnly`), also when that changes while the document is open. Until the backend answers, what it said the last time in this browser counts, so someone who could edit can still edit offline, and a reader can't. `readOnly` on `<molat-editor>` stays yours: `true` always makes it read-only, and `false` never opens a document the person may not edit.
- **Images** are uploaded to `backend.assets`, if it has one.
- **Other parts of the page** (the toolbar, the menus, the panels) take `opened.editor` as their `controller`. Comments, suggestion details, link previews and AI are not connected by this call.
- **Names.** Suggestions and comments carry their author's id. Set `element.authorNames = (author) => users.get(author.id)?.name` to show names, and set it again when more names have loaded. Each time it is set, every name is looked up and drawn again, so in React keep the function stable (`useCallback`).
- **A new document** starts as an empty paragraph. Pass `{ starter }` for other content, and give its blocks fixed ids: two people who open a new document at the same moment then get it once, not twice.
- **It rejects** with a `DocumentError` when the document can't be opened, and leaves the element as it was. Offer to try again, or to sign in, by its [`code`](#errors). In realtime, a document this browser has a copy of opens offline.
- **Closing.** `await opened.close()` before you leave the document inside your app. It empties the element, then keeps or saves the last edit. When that fails, or isn't done after about 10 seconds, it rejects with a `DocumentError`. `isKeptInBrowser` says whether the edits are safe in this browser: they are saved when the same document is opened here again. When they aren't, `opened.editor.doc` still has the text.
- **Another document in the same element.** Close the first, then call `connectBackend` again. If two calls overlap, the element shows the document asked for last.

In React, open it in an effect:

```tsx
useEffect(() => {
  const opening = connectBackend(backend, documentId, ref.current!);
  opening.catch(showError);
  return () => void opening.then((opened) => opened.close().catch(showError), () => {});
}, [backend, documentId]);
```

`showError` gets a `DocumentError` both times. One from `close()` with `isKeptInBrowser` can say "Your last edits are kept in this browser and will be saved when you open the document again".

## Errors

`opened.error`, and what `connectBackend` and `close()` reject with, is a `DocumentError` for every kind of document. Its `code` says what to do; the backend's own [`BackendError`](errors.md) is its `cause`.

| `code` | What it means |
|---|---|
| `offline` | The backend can't be reached or can't answer now. An open document tries again by itself. |
| `unauthorized` | Sign in again. |
| `no-access` | This user may not open the document. |
| `read-only` | This user may read it but not change it. Edits made before that was known wait in this browser or page. |
| `not-found` | It doesn't exist, or nobody has written to it yet and this user may not. |
| `conflict` | Someone else saved first, and your backend has no `create` to keep this version as a draft. |
| `document-too-large` | The backend doesn't take a document or change of this size. |
| `refused` | The backend, or the browser, can't use the document or the change. `message` says why. |
| `storage-full`, `storage-unavailable`, `local-copy-unreadable`, `local-copy-cleared` | This browser can't keep the document, or its copy can't be used. |

## Realtime

```ts
if (opened.kind === "realtime") {
  document.querySelector("molat-sync-status")!.provider = opened; // "Synced", "Offline", …
  opened.onChange(() => showPeople(opened.peers)); // [{ peerId, name, color, caret: { blockId, offset } | null, selection }]
}
```

- **Lost access.** Edits that weren't sent yet wait in this browser, and `opened.error` is `read-only`. They are sent if the access comes back. A backend that states the access only when it connects (over SSE) shows it by refusing an edit: the editor locks then, and the edit is tried again every 30 seconds.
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

To ask the user before leaving, instead of keeping the edits in this browser:

```ts
await opened.save();
if (opened.status !== "saved" && (await askToLoseEdits(opened.error))) await opened.discard();
if (opened.status === "saved") await opened.close();
```

### When someone else saved first

By default their version stays, and this one is kept as a new document (`draftId`) that further edits go to. Let the user choose: close the document and open it again to see theirs, or call `opened.replaceTheirs()`. A store without `create` can't keep a draft (`draftId` is null), so the version stays in the page, and in this browser after `close()`, until the user chooses. To show theirs then, call `opened.discard()` before you close.

To merge instead, so that two people can change different paragraphs, pass a merge hook:

```ts
import { mergeByBlock } from "@molat/backend-git/github"; // works with every store, and in a browser

const opened = await connectBackend(backend, "my-document", document.querySelector("molat-editor")!, { merge: mergeByBlock });
```

The hook gets the version both started from, this one and theirs. What it returns is saved, and shown in the editor around the caret, with what was typed meanwhile. Undo takes back only this person's edits. A block both changed can't be merged, so then this version becomes a draft as above. The Git stores can merge by themselves (`mergeOutsideEdits: true`) and need no hook. Other people's changes show up when this person's next save meets them; to see them as they are typed, use a backend with `updates`.

### Edits kept in this browser

While someone types, the edits that aren't saved yet are also written to this browser, at most once a second and when the page is hidden. After a reload, a crash or a failed `close()`, they come back when the document is opened again, and are saved then. If someone else saved the document meanwhile, the edits become a draft like after any other conflict, unless the store merges by itself: the merge hook isn't used for them.

- **What can be lost.** A reload or a closed tab loses nothing, unless the document is too big for `localStorage` (about 5 million characters). A crash can lose the last second of typing, and more in a document so big that writing it takes over 50 ms: up to 20 times as long as a write takes.
- **After a conflict**, open the document they were typed in, not only the draft: the edits come back with `opened.conflict` set and are saved to the draft. Opening the draft itself brings them back too.
- **Two tabs** of one document each keep their own edits. A tab never shows or deletes the edits of another one that is still open. If several tabs crashed, each time the document is opened it brings back the edits of one of them.
- **They are deleted** once a save succeeds, and by `opened.discard()`.
- **Only over HTTPS** (or on localhost): on other pages the browser has no Web Locks to tell open tabs from closed ones, so there the edits are kept by `close()` only.
- **Sign-out.** They are in the same database as a realtime copy (`molat-user-<actor id>`). Delete them with `clearLocalCopy("all", { databaseName })`, or with `{ documentId }` for one document, as [for realtime](#realtime). It also deletes what a page left in `localStorage` while it was going away, which deleting the database yourself doesn't. After you delete the database, a document that is still open keeps what is typed from then on. A document that is still open keeps nothing in this browser after that.

## No server

Everyone who uses this browser profile sees the same document. `opened.error` is set when the browser can't keep it, for example when it has no room left.

A whole page built on `connectBackend` is in [`examples/backends/editor`](../../examples/backends/editor/README.md).
