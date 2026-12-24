# Use a Git repo or an Obsidian vault

`@molat/backend-git` keeps Molat documents as Markdown files in a Git repository: one file per document, one commit per save. Point it at a working tree on disk (a project's `docs/` folder, an Obsidian vault that is also a Git repo) or, without a clone, at a GitHub repository through the GitHub REST API. Either way it is a `DocumentStore` (see [docs/backend/document-store.md](backend/document-store.md)), so the editor loads and saves through it like any other backend.

## On disk

```ts
import { createGitDocumentStore } from "@molat/backend-git";

const documents = createGitDocumentStore({
  root: "/home/ann/vault",           // a Git working tree, or a folder inside one
  actor: { kind: "user", id: "ann" }, // the commit author; one store per actor
});

const opened = await documents.load("projects/launch"); // projects/launch.md, or null
const { version } = await documents.save("projects/launch", doc, opened!.version);
```

- **Document ids are paths without `.md`.** `projects/launch` is `projects/launch.md` below `root`. An id can't leave the folder, pass a symbolic link or name `.git` in any spelling.
- **Every save is one commit** on the current branch, made with Git's plumbing: no hooks, filters or editor run, and the user's own staged work is never part of it. The commit's trailers (`Molat-Actor`, and `Model` and `Run-Id` for an agent) say who made the change.
- **The version is the SHA-256 of the file.** A file edited outside the editor (in Obsidian, by a pull) has a new version, so the next save on the old one is a `conflict` unless merging is on (below).
- **History.** `listHistory(id)` lists the commits that touched the file, `loadAt(id, commit)` reads it at one of them, and `restore(id, commit, version)` saves that old text as a new commit.

The git program must be on `PATH` (or pass `gitPath`). Files are capped at 256 KiB, and the workspace at 10,000 files and 256 MiB (`limits`).

## An Obsidian vault

An Obsidian vault is a folder of Markdown files, so the store reads it as it is:

- **Front matter is kept** exactly as written. Molat reads and writes only the Markdown after it.
- **Block ids are added on the first save.** A file Molat hasn't saved yet has no ids; it opens normally, and its first save adds an id comment (`<!-- b:… -->`) to each block, as one commit named "Add block ids to …". Later saves change only the lines of the blocks that changed.
- **Syntax Molat Markdown doesn't have** (wiki links, embeds, callouts with a title or of a kind GitHub doesn't have) is read as plain Markdown, which can change how it is written back. Try the store on a copy of the vault first.
- **Pending suggestions and comment anchors are part of the file.** While a suggestion is pending, the file holds both sides of it: suggested text as `{++new++}` and `{--old--}`, and each block where the editor shows it now, with what is suggested for it in the comment that names it (`<!-- b:p2 suggestion:{"kind":"insert",…} -->`). An empty `<p></p>` with such a comment keeps the former place of a moved block. Obsidian and GitHub hide the comments, so there a suggested new block looks like any other. A load gives the suggestions back, so they can still be accepted or rejected.
- **Who suggested a change is what the file says**, and anyone who can write to the repository can write that. Pass `keepReviewMarks: false` to drop suggestions and anchors when loading: the text and the blocks stay, also those that were only suggested, and the next save writes them without their suggestions.

The vault must be inside a Git working tree. Run `git init` in it once if it isn't.

## Edits made outside the editor

By default a save on a version that is no longer the file's is a `conflict`, as every `DocumentStore` must do, and the editor lets the user choose.

With `mergeOutsideEdits: true` the store merges instead, block by block, by block id:

```ts
const documents = createGitDocumentStore({ root, actor, mergeOutsideEdits: true });

const result = await documents.save(id, doc, baseVersion);
if (result.merge) {
  editorDoc = result.merge.doc; // REQUIRED: continue from the merged document
}
version = result.version;
```

- A block only one side changed takes that side; blocks added or deleted on one side are added or deleted.
- Lists, tables and quotes are merged inside: a different item or cell changed on each side merges cleanly, and both sides can add items to the same list and delete others. In a table or a quote one side can add, delete or move rows, columns or blocks while the other edits. The same item or cell changed on both sides, an item changed on one side and deleted on the other, items moved differently on both sides, or rows or columns changed on both sides is a conflict of the whole list or table. So is a rowspan or colspan changed on one side while the other adds, deletes or moves rows or columns, and any merge that would leave a table with overlapping cells or an empty slot neither side had.
- A block both sides changed (or one changed and the other deleted) is a `conflict` and nothing is written. With `blockConflicts: "keep-both"` the save goes through: their block stays and yours follows it as a copy with a new id, and `result.merge.conflicts` lists each one.
- The save writes a different document than the one it was given, so the caller must replace its document with `result.merge.doc`. A caller that keeps its own document would revert the outside changes with its next save. That is why merging is off by default.
- **With `connectBackend`** there is nothing to do: the editor shows the merged document and goes on from it. A block changed on both sides ends in a draft, as with merging off.
- The merge needs the text the editor loaded. The store keeps its last 32 loaded or saved files, and otherwise looks for that version in the file's latest commits. If it can't be found, or the file had no block ids, the save is a `conflict`.
- `restore` never merges.

## A GitHub repository, without a clone

`createGitHubStore` is the same store over the GitHub REST API, for a server, a worker or a browser that has no clone. It uses `fetch` and has no other dependency.

```ts
import { createGitHubStore } from "@molat/backend-git/github"; // no Node built-ins, so a browser can load it

const documents = createGitHubStore({
  owner: "acme",
  repo: "handbook",
  branch: "main",
  folder: "docs",                    // optional: documents live below this folder
  token: () => installationToken(),  // or a fixed token string
  actor: { kind: "user", id: "ann" },
  mergeOutsideEdits: true,           // optional: see "Edits made outside the editor"
});
```

To put it behind the editor:

```ts
import { connectBackend } from "@molat/sync/backend";

const backend = { identity: { actor }, documents };
const opened = await connectBackend(backend, "guides/setup", document.querySelector("molat-editor")!, { saveAfterMs: 10_000 });
```

[A whole page](#a-whole-page-from-an-empty-folder) is below, and [`examples/backends/github`](../examples/backends/github/README.md) is a bigger one, with a small vault to try it on.

- **The token** is a fine-grained personal access token or a GitHub App installation token with Contents read and write on that one repository. Pass a function to hand the store a fresh token as the old one expires: it is called before every request. The token goes only in the `Authorization` header, only to the API's own origin, and never into an error message.
- **One commit per pause.** GitHub limits how many writes a token may make in an hour, so save some seconds after the last edit (`saveAfterMs`), not one.
- **Read-only.** `load` says `isReadOnly` when the token's user can't push to the repository or it is archived, so the editor opens read-only. GitHub doesn't say what a token was granted, so a token with less access than its user is found out by its first refused save; documents loaded in the minute after that are read-only.
- **The version is the file's Git blob id.** A save sends it back with the write, so GitHub itself refuses the save when the file changed since: the check and the commit are one step, across processes too.
- **Merging** works as on disk, with the same `mergeOutsideEdits`. The text the editor loaded is the blob its version names, read with `GET /repos/{owner}/{repo}/git/blobs/{version}` when the store doesn't have it in memory.
- **History.** `listHistory` reads the commits API (at most 100 entries), `loadAt` and `restore` work as on disk, and `listDocuments()` lists the Markdown files in `folder`.
- **Commits** have the actor as author and the token's owner as committer, so an App's commits are signed by GitHub.

### A whole page, from an empty folder

Molat isn't on npm yet, so make its packages from a clone first ([step 4 of the setup](../site/setup.md#4-use-molat-in-your-own-project)). Then, in a new folder beside the clone:

```bash
npm init -y
npm install vite typescript yjs ../molat-packages/*.tgz
```

Make a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for the one repository, with **Contents: Read and write**, and **Pull requests: Read and write** to propose changes. Then add two files. `index.html`:

```html
<!doctype html>
<html lang="en">
  <meta charset="utf-8" />
  <title>Notes</title>
  <p id="status" role="status">Opening…</p>
  <button id="open-theirs" hidden>Open theirs</button>
  <molat-branch-bar></molat-branch-bar>
  <molat-toolbar></molat-toolbar>
  <molat-editor></molat-editor>
  <molat-history-panel></molat-history-panel>
  <script type="module" src="/main.ts"></script>
</html>
```

`main.ts`, with your own repository's names in it:

```ts
import "@molat/elements";
import "@molat/elements/styles.css";
import { createGitHubStore } from "@molat/backend-git/github";
import type { Actor } from "@molat/engine";
import { connectBackend } from "@molat/sync/backend";

const actor: Actor = { kind: "user", id: "ann" }; // the commits' author
const branch = "ann/setup";                       // saves go here, so main stays as it is
const documentId = "guides/setup";                // docs/guides/setup.md

const documents = createGitHubStore({
  owner: "acme",
  repo: "handbook",
  branch,
  folder: "docs",
  token: () => (sessionStorage.token ??= prompt("GitHub token") ?? ""),
  actor,
  mergeOutsideEdits: true, // what others push to other paragraphs is merged
});

const status = document.querySelector("#status")!;

async function openDocument() {
  await documents.startBranch("main"); // does nothing when the branch is there
  const opened = await connectBackend({ identity: { actor }, documents }, documentId, document.querySelector("molat-editor")!, { saveAfterMs: 10_000 });
  // A backend that only has `documents` always opens as "saved".
  if (opened.kind !== "saved") throw new Error(`opened as ${opened.kind}`);
  return opened;
}

const opened = await openDocument().catch((error: Error) => {
  status.textContent = `Can't open the document: ${error.message}`;
  delete sessionStorage.token; // asks again after a reload
  throw error;
});
document.querySelector("molat-toolbar")!.controller = opened.editor;

/** Saves now, or throws the reason it can't. */
async function saveNow() {
  await opened.save();
  if (opened.status !== "saved") throw opened.error?.cause ?? new Error("The last edits aren't saved.");
}

const openTheirs = document.querySelector<HTMLButtonElement>("#open-theirs")!;
openTheirs.addEventListener("click", () => location.reload());

const history = document.querySelector("molat-history-panel")!;
history.documentId = documentId;
history.history = {
  listHistory: documents.listHistory,
  loadAt: documents.loadAt,
  async restore(id, commit) {
    await saveNow(); // so what was typed is a version too
    const newest = await documents.load(id);
    return documents.restore(id, commit, newest?.version ?? null);
  },
};
history.addEventListener("molat-history-restore", () => location.reload());

document.querySelector("molat-branch-bar")!.branch = {
  name: branch,
  into: "main",
  async propose(title) {
    await saveNow();
    return documents.openPullRequest("main", { title });
  },
};

let shown = "";
function show() {
  const { status: saving, error, conflict } = opened;
  status.textContent = conflict ? `Someone else changed the same text. Yours is kept as ${conflict.draftId}.` : error ? `Not saved: ${error.message}` : saving;
  openTheirs.hidden = !conflict;
  if (saving === "saved" && shown !== "saved") void history.refresh();
  shown = saving;
}
opened.onChange(show);
show();
```

Run `npx vite` and open the address it prints. If `tsc` checks the page too, set `"types": ["vite/client"]` in `tsconfig.json`, which tells it about the stylesheet.

- **Saving.** Ten seconds after the last edit there is a commit on `ann/setup`. The first one also adds the block ids.
- **Offline.** An edit made offline says "Not saved" and is saved when the connection is back, also after a reload. Opening a document needs the connection: a reload while offline can't show the text, and it comes back with the next one that works.
- **Someone else changed the same paragraph.** Their version stays in `docs/guides/setup.md`, and yours is kept as a file `draft-….md` in `docs`, where further edits go too. "Open theirs" loads the page again.
- **Whose token?** The page holds the user's own token, so only run it where every script on the page is yours. [The example's README](../examples/backends/github/README.md#in-an-app-of-your-own) says how an app with accounts does it.
- **Starting on `main`** and moving to a branch from the page is a little more work: see [the branch bar](#the-branch-bar).

### A branch and a pull request

When the main branch is protected, or others read a text before it goes live, give each person or document a branch:

```ts
import { createGitHubStore } from "@molat/backend-git/github";

const documents = createGitHubStore({
  owner: "acme",
  repo: "handbook",
  branch: "ann/setup-guide",
  folder: "docs",
  token: () => installationToken(),
  actor: { kind: "user", id: "ann" },
});

await documents.startBranch("main"); // made from main the first time, left as it is after that
// …open, edit and save documents as usual, then:
const { number, url, isNew } = await documents.openPullRequest("main", { title: "Rewrite the setup guide" });
```

- `startBranch("main", { documentId, version })` starts the branch where `main` last had the document at that version. Text someone wrote on that version then goes in, also when others changed the same words on `main` meanwhile; the pull request shows that conflict.
- Asking again while the pull request is open returns the same one, so one button can both open it and show it.
- With nothing changed on the branch the call is `invalid`. Save in the editor first, as only saves that were already started are waited for, and check that the save succeeded: a pull request opened after a failed save doesn't have the last text.
- The token also needs **Pull requests: Read and write**. Without it `openPullRequest` is `forbidden`, and everything else works.
- Merging, closing and deleting the branch happen on GitHub. After a merge, delete the branch there: the next `startBranch` makes it again from the new `main`.

### Errors and rate limits

Every failure is a `BackendError`:

| GitHub answers | Kind | What to do |
|---|---|---|
| 401 | `unauthorized` | Get a new token. |
| 403 | `forbidden` | The token can't write to this repository. |
| 409 that names a rule of the branch | `forbidden` | The branch is protected. Save to a branch of your own. |
| 429, or 403 with a rate limit | `rate-limited` | Wait `retryAfterMs` (from `retry-after` or `x-ratelimit-reset`, at most an hour; 60 s with no hint). |
| 404 | `not-found`, or `null` from `load` | The repository, branch or file isn't there, or the token can't see it. |
| 409, or 422 for an existing file | `conflict` | The file changed since it was loaded (or merging found blocks changed on both sides). |
| 409 while the file is unchanged | `unavailable`, `retryAfterMs` 500 | Only the branch moved; save again. |
| 413 | `too-large` | |
| 5xx | `unavailable` | Try again later. |
| no answer in time | `offline` | |

Answers are untrusted: each is size-capped, JSON depth is capped before parsing, and file content must match the size and blob id GitHub reports.

## The history panel

`<molat-history-panel>` (in `@molat/elements`) lists a document's saved versions, newest first, and restores one. It takes any store with `listHistory` and `restore`, so both Git stores work:

```ts
import "@molat/elements";

const panel = document.querySelector("molat-history-panel")!;
panel.history = documents;      // createGitDocumentStore(...) or createGitHubStore(...)
panel.documentId = id;
panel.version = version;        // the version the editor has loaded; keep it current after each save
panel.addEventListener("molat-history-restore", async (event) => {
  const { documentId } = event.detail;
  if (documentId !== id) return;  // the page shows another document now
  const loaded = await documents.load(documentId);
  if (documentId !== id || !loaded) return;  // it switched while the document loaded
  editorDoc = loaded.doc;       // continue from the restored document
  version = loaded.version;
});
```

- **Changes** lists what a version changed since the one before it, block by block: added, removed, changed (with the words), moved and formatted. The save that adds block ids to a file shows only the edit. It needs `loadAt`, which both Git stores have; a store without it has no Changes button. Each version is read when its changes are first opened.
- Restore asks first, then saves the old version as a new one on top of `version`, so the versions after it stay in the history. A restore the store refuses (the document changed since it was loaded) keeps the question open with the reason.
- Changing `documentId` or `history` closes the question. A restore that finishes after the change doesn't touch `version` and isn't reported, because the panel shows another document now.
- Commit subjects and author names come from the repository, so the panel shows them as text only, on one short line. It shows at most 50 versions.
- For someone who may only read the document, set a `history` without `restore`: the versions are listed with no Restore buttons.

With `connectBackend` you don't have the version, so leave `panel.version` alone and give the panel a `restore` that finds it, as [the whole page](#a-whole-page-from-an-empty-folder) does. `historyOf` in [`examples/backends/github/src/index.ts`](../examples/backends/github/src/index.ts) also refuses when someone pushed a version the page hasn't shown.

## The branch bar

`<molat-branch-bar>` (in `@molat/elements`) shows which branch the document is on and offers the next step: **Start a branch** on the branch others read, **Propose changes** on any other. That one saves, asks for a title, opens the pull request and shows its link. Give it a `branch`:

```ts
import { createGitHubStore } from "@molat/backend-git/github";
import "@molat/elements";

const documents = createGitHubStore({ owner: "acme", repo: "handbook", branch: "ann/setup-guide", token, actor });
const bar = document.querySelector("molat-branch-bar")!;
bar.branch = {
  name: "ann/setup-guide",      // the store's branch: the one the document is saved to
  into: "main",                 // the branch others read
  async propose(title) {
    await saveNow();            // from the whole page above: throws when it isn't saved
    return documents.openPullRequest("main", { title });
  },
};
```

- `start(name)` moves the document to another branch. A store is on one branch, so this makes a second store, calls its `startBranch` with the version the person opened, saves there what isn't saved yet, and opens the document again. Hold the automatic save meanwhile, or the text also lands on the first branch. `branchOf` in [`examples/backends/github/src/index.ts`](../examples/backends/github/src/index.ts) does all of it, for `propose` too.
- Leave `start` and `propose` out for someone who may only read: the bar then shows the branch's name.
- Reject with a `BackendError`: the bar says what is wrong in plain words and keeps what was typed.
- To try it without GitHub: `npm run dev -w @molat/playground`, then `/backends.html?backend=branches`.

## Not here yet

A store for a folder the browser opens itself ([#999](https://github.com/ArnabChatterjee20k/molat/issues/999)).

The package's [README](../packages/backend-git/README.md) has every detail: limits, what happens with several processes, and the full error rules.
