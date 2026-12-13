# @molat/backend-git

A `DocumentStore` over a local Git working tree: a document id is a path without `.md` (`notes/ideas` is `notes/ideas.md`), and every save is one commit by the store's actor.

## What a save does

- Reads the file, checks the base version (the SHA-256 of the file's bytes), and writes the new bytes through a temporary file and a rename.
- Commits with Git's plumbing, so no clean, smudge or process filter, no hook and no editor ever runs: `hash-object --no-filters` stores the bytes as they are, a temporary index that starts from HEAD gets that one path changed, `commit-tree` writes the commit (author and committer are the actor, the trailers name it), and `update-ref` moves the branch only if it is still where the save started.
- The user's staged work is never part of the commit. The user's own index gets the one path updated, as `git commit --only` did. That index write runs with every configured clean, smudge and process filter switched off, because Git can re-read recently written files through them when it writes an index.
- A save whose content equals HEAD (the working file was edited outside the editor and the save puts it back) writes the file and makes no commit.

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
