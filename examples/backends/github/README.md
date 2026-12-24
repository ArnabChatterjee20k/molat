# Example: a page on a GitHub repository

A folder of Markdown files in a GitHub repository is the document store: one file per document, one commit per save, and the commits are the history. There is no server of your own. `createGitHubStore` talks to the GitHub REST API from the page, `connectBackend` puts the file in `<molat-editor>`, `<molat-history-panel>` lists its commits and restores one, and `<molat-branch-bar>` starts a branch and opens its pull request.

It is one file, [`src/index.ts`](src/index.ts), on top of the page in [`examples/backends/editor`](../editor/README.md). [Use a Git repo or an Obsidian vault](../../../docs/git-repo-or-obsidian-vault.md) explains the store.

[`vault/`](vault) is a small folder of notes with no block ids, as Obsidian or any text editor would leave them. Copy it into a repository to have something to open.

## Try it on a repository of yours

1. Make a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for that one repository, with **Contents: Read and write** and nothing else.
2. Run `npm run dev -w @molat/playground`.
3. Open `http://localhost:5199/backends.html?backend=github&owner=you&repo=notes&folder=vault&doc=Welcome`. Add `&branch=…` for a branch other than `main`.

The page asks for the token and keeps it in the tab's session storage. Ten seconds after your last edit it makes a commit, so use a repository or a branch where that is fine.

## In an app of your own

- **Whose token?** This page holds the user's own token, so only run it where every script on the page is yours. For an app with accounts, use a GitHub App: your server keeps the app's key, runs `createGitHubStore` with an installation token, and gives the browser a store of its own, such as the one in [`examples/backends/rest`](../rest/README.md).
- **One commit per pause.** GitHub limits how many writes a token may make in an hour. `saveAfterMs` is ten seconds here; the default of one second is meant for a database.
- **Text that others read first.** The branch bar above the toolbar starts a branch of the writer's own, with the text that isn't saved yet, also what a protected `main` refused, and proposes its changes in a pull request. `mainBranch` names the branch others read when it isn't `main`. The token then also needs **Pull requests: Read and write**.

  ![The branch bar on main, on a branch of one's own, and after proposing, in light and dark](branch-bar.png)
- **Someone else pushed.** Changes to other parts of the text are merged when you next save, and the editor shows them (`mergeOutsideEdits: true`). When you both changed the same paragraph, their version stays, yours is kept as `draft-….md` in the same folder, and the page asks which one to continue with.

## Tests

```bash
npx vitest run examples/backends/github
```

They run on an in-memory GitHub that answers the endpoints the store uses. It is a mock: nothing here reaches github.com. `apps/playground/e2e/backends.spec.ts` runs the page on it in Chromium.
