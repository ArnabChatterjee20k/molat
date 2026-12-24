# @molat/backend-git

`createGitDocumentStore` is a `DocumentStore` over a local Git working tree (for GitHub without a clone, see [GitHub mode](#github-mode)): a document id is a path without `.md` (`notes/ideas` is `notes/ideas.md`), and every save is one commit by the store's actor.

## What a save does

- Reads the file, checks the base version (the SHA-256 of the file's bytes), and writes the new bytes through a temporary file and a rename.
- A save on a version that is no longer the file's (it was edited outside the editor: a commit, Obsidian, a pull) is a `conflict`. With the option `mergeOutsideEdits: true` it is merged instead, block by block by block id (the editor's document is first put in the form a file gives). Blocks only one side touched take that side. A list, table or quote both sides changed is merged inside, item by item and cell by cell: a different item or cell changed on each side merges cleanly, both sides may add items to the same list and delete others, and one side may also move items, or add, delete or move rows, columns or the blocks of a quote, while the other edits. Items both sides add at the same place are kept together, one side's after the other's. A block typed into the file without an id gets one from its text and place, the same on every read, so it is one block to the merge. A list's id is on its first line, so a line typed above that one takes it away: the merge finds the list by its items, when those that are left are together in one list with no item of another. A list in which no line has an id yet can't be found that way, and an edit in it is a `conflict`. The store never guesses between blocks with the same text. When one of them has no id, lost it in the file, or was copied with it, and it can't be told which one an edit was made to, a save that edits, deletes or moves it, or adds something right after it, is a `conflict`, with either `blockConflicts`. So is one on a line that was typed in the file and is now in another place there: it may be a new line with the same text. Lines typed around it don't matter. One thing can't be seen in a file: someone deletes a line's id comment by hand, or copies a line with it, and then another editor saves, which gives every line an id. The ids in the file are trusted from then on. When the same item or cell changed on both sides, an item one side deleted changed on the other or is in another list there, both sides moved the items of a list differently or together deleted all of them, one side made the list another kind (bullets to tasks) while the other added an item, both sides added, deleted or moved rows and columns in the same table (or blocks in the same quote), one side changed a cell's rowspan or colspan while the other added, deleted or moved rows or columns of that table, or the merged table would have a cell over another or an empty slot that neither side had, the whole top-level block is a block conflict. A block conflict is a `conflict` and nothing is written, or with `blockConflicts: "keep-both"` the block stays as theirs with ours as a copy under new ids. The base text is found in the store's last 32 loaded or saved files, else in the file's latest 50 commits (one `git cat-file --batch-check` for the sizes, then `git cat-file --batch` for the versions, newest first, as many at a time as fit git's output cap of 16 MiB; a past version over `maxFileBytes` is skipped); when it is in neither, or the document has no block ids, the save is a `conflict`.
- **A merge saves a different document than the one given.** The result's `merge.doc` is what was saved and `merge.conflicts` lists the blocks both sides touched. The caller MUST replace its document with `merge.doc` and continue from the returned version; a caller that keeps its own document would revert the outside changes with its next save. That is why merging is off by default. `restore` never merges.
- Commits with Git's plumbing, so no clean, smudge or process filter, no hook and no editor ever runs: `hash-object --no-filters` stores the bytes as they are, a temporary index that starts from HEAD gets that one path changed, `commit-tree` writes the commit (author and committer are the actor, the trailers name it), and `update-ref` moves the branch only if it is still where the save started.
- The user's staged work is never part of the commit. The user's own index gets the one path updated, as `git commit --only` did. That index write runs with every configured clean, smudge and process filter switched off, because Git can re-read recently written files through them when it writes an index.
- A save whose content equals HEAD (the working file was edited outside the editor and the save puts it back) writes the file and makes no commit.

## Limits

`limits` caps what a workspace may hold; past a limit a save is `too-large`, and a file over `maxFileBytes` or `maxMarkdownWork`, or nested deeper than the Markdown reader takes, also doesn't load and is `too-large`.

| Limit | Default | What it caps |
| --- | --- | --- |
| `maxFileBytes` | 256 KiB | One document file, in bytes. |
| `maxMarkdownWork` | 300 000 | The parsing work one document file may need (`maxWork` of `fromMarkdown`, an estimate that grows with the text and with its inline syntax). The default fits 256 KiB of ordinary paragraphs with their id comments. |
| `maxFiles` | 10 000 | Files in the workspace (tracked, plus untracked and not ignored). |
| `maxTotalBytes` | 256 MiB | Bytes in all those files together. |
| `gitTimeoutMs` | 30 s | One git command. |

Every save reads its file back with the same caps a load uses before anything is written, so every document that saves loads again: a document over `maxMarkdownWork`, or nested deeper than the Markdown reader takes, is refused as `too-large`. GitHub mode has `maxFileBytes` and `maxMarkdownWork` with the same defaults and the same check.

## Several processes

Inside one process, saves to a workspace run one at a time. Between processes:

- The commit is safe: if another process moved the branch, `update-ref` fails and the save is `unavailable` with a retry hint.
- The file write is not covered by any lock. Git's index lock doesn't cover it, and a rename can't be made conditional. The store checks the version when the save starts, does the slow checks (limits, folders), and checks the file again right before the rename. An edit made by another process in the moments between that check and the rename is lost.
- Folders have the same kind of gap. The store checks that no folder on the path is a symbolic link, but a folder swapped for a symbolic link after that check is still followed by the write, because Node has no `openat` to pin the folder. This takes someone with write access to the workspace acting at the same moment.
- If the commit is made but the user's own index can't be updated to match (for example a repository file locks it), the save still succeeds and the commit stays; the failure goes to `onIndexNotUpdated` (default: `console.warn`). Until the index is fixed, the file shows as a staged change.

## Commit history and actors

`listHistory` reads the actor from the commit's trailers (`Molat-Actor`, `Model`, `Run-Id`). Anyone who can commit to the repository can write those lines, so the actor is a label and isn't verified. The commit's author and committer fields are just as unverified unless commits are signed, which this store doesn't check.

## Document ids

An id can't leave the workspace or pass a symbolic link, and a path component can't be `.git` in any spelling Git itself treats as `.git`: any letter case, trailing dots and spaces, the short name `git~1`, or code points that HFS+ ignores.

## GitHub mode

`createGitHubStore` is the same store over the GitHub REST API, for a repository you don't have a clone of (a server, a worker, a browser). It uses the global `fetch` (or the one you pass) and needs no other dependency. Import it from `@molat/backend-git/github`: the package root also holds the local store, which needs Node.

```ts
import { createGitHubStore } from "@molat/backend-git/github";

const store = createGitHubStore({
  owner: "acme",
  repo: "handbook",
  branch: "main",
  folder: "docs",                  // optional: documents live below this folder
  token: process.env.GITHUB_TOKEN!, // or a function that returns the current token
  actor: { kind: "user", id: "ann" },
});
```

- **Files and caps.** A document id is a path without `.md` below `folder`, with the same id rules as the local store. The file is Molat Markdown with block ids, front matter kept, read with the Markdown reader's own size and depth caps and a file cap of 256 KiB (`limits.maxFileBytes`, at most 1 MiB, the most the contents API returns inline).
- **Versions.** A document's version is the file's Git blob id. A save reads the file, compares it with the base version, and sends the id back with the write, so GitHub itself answers 409 when the file moved in between: the check and the commit are one step, across processes too. A create sends no id, and GitHub refuses it (422) when the file exists. Both are a `conflict`.
- **Merging outside edits.** With `mergeOutsideEdits: true` (and `blockConflicts`), a save on a stale version merges block by block, inside lists and tables too, exactly as the local store does, and the caller must adopt `merge.doc`. The base text is the blob the version names: from the store's last 32 loaded or saved files, else one `GET /git/blobs/{version}` (same size, base64 and blob-id checks as a file). When that blob isn't there (404, 422), is over `maxFileBytes`, or has no block ids, the save is a `conflict`. The merged file is written with the current blob id, so GitHub still refuses it (409) if the file moved again. `restore` never merges.
- **One commit per save**, on the branch, with the actor as the commit author and the same `Molat-Actor`, `Model` and `Run-Id` trailers as the local store. The committer is the token's owner (GitHub signs those commits when the token is an App's); setting a different committer would turn that off.
- **History.** `listHistory` reads the commits API for the file (at most 100 entries), `loadAt` reads the file at a commit, and `restore` saves an old version as a new commit on the current version. `listDocuments` lists the Markdown files in `folder` from the branch's file tree.
- **Branches and pull requests.** A store is on one branch. `startBranch(from)` makes that branch where `from` is now, or leaves it as it is when it exists (`isNew: false`). With `startBranch(from, { documentId, version })` it starts where `from` last had the document at that version, so text written on that version can be saved there whatever others changed on `from` since. `openPullRequest(into, { title, body })` waits for the saves on their way, then opens a pull request into `into`, or returns the open one unchanged (`isNew: false`). It is `invalid` when the branch has no commit that `into` lacks. The token also needs "Pull requests: read and write" for it; without that the call is `forbidden`. The store never merges a pull request and never deletes a branch.
- **Read-only.** A load asks `GET /repos/{owner}/{repo}` for the access, at most once a minute. `isReadOnly` is true when the repository is archived, or its `permissions` say the token's user can pull but not push. For an app's installation token (`ghs_…`) the permissions are ignored, because they describe a user. They also don't show what a token was granted, so a save refused with 403 makes loads read-only for a minute. When the access can't be read, the document is editable.
- **Errors.** 401 is `unauthorized`; 403 is `forbidden`, except when GitHub says the rate limit was reached (`x-ratelimit-remaining: 0`, `retry-after`, or a rate-limit message), which is `rate-limited` with `retryAfterMs` from `retry-after` or `x-ratelimit-reset` (at most an hour; 60 s when GitHub gives no hint), as is every 429. 404 is `not-found` for a save, and `null` for a load, after a second request confirms the branch exists (a missing file and a missing repository are both 404). A 409 on a save that names a rule of the branch (it is protected) is `forbidden`, and loads stay editable. Any other 409 is `conflict` only when the file's version changed; when a 409 comes back and the file is still the version the save sent (the branch moved because of a commit to another file), the save is `unavailable` with a 500 ms `retryAfterMs` and the caller saves again (the store doesn't retry itself). Saves of one store instance run one at a time. A missing-file load asks the branch each time, so a deleted branch is `not-found`. Branch names with a part starting with `.` or ending in `.lock` are refused. 413 `too-large`, 5xx `unavailable`, a connection that fails or times out `offline`, and any other 4xx `invalid`. Messages hold the status only, never the server's text or the token.
- **The token** goes only in the `Authorization` header, only to the API's own origin (`https://api.github.com`, or `apiBaseUrl` for GitHub Enterprise Server, which must be https). Redirects are followed only within that origin, at most 3 times, and a write is repeated only for 307 and 308.
- **Answers are untrusted.** Each is read up to `limits.maxResponseBytes` (8 MiB) and cut off as soon as it is longer, JSON nesting is capped before parsing, file content must be strict base64 of the size the API reports, and its Git blob id must match the id reported. Every request has a deadline (`limits.requestTimeoutMs`).

Tests run the conformance kit against an in-memory fake of the endpoints at the HTTP level (`test/github-fake.ts`).

Not in GitHub mode: a check of the total size of all files (the workspace file and byte caps of the local store don't apply; GitHub's own limits do).
