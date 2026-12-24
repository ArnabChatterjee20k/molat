![Molat: write together, agents too](.github/assets/cover.png)

<p>
  <a href="https://github.com/ArnabChatterjee20k/molat/actions/workflows/ci.yml"><img alt="CI status" src="https://shieldcn.dev/github/ci/ArnabChatterjee20k/molat.svg?workflow=ci.yml&variant=secondary" /></a>
  <a href="https://github.com/ArnabChatterjee20k/molat/commits/main"><img alt="Last commit" src="https://shieldcn.dev/github/last-commit/ArnabChatterjee20k/molat.svg?variant=secondary" /></a>
  <a href="https://github.com/ArnabChatterjee20k/molat/stargazers"><img alt="GitHub stars" src="https://shieldcn.dev/github/stars/ArnabChatterjee20k/molat.svg?variant=secondary" /></a>
</p>

# Molat

Molat is a rich-text editor for the web. It has its own document engine, a UI made of web components, real-time collaboration and offline sync, and an API built for coding agents as well as people.

The website, with a live demo and the docs, is at **[arnabchatterjee20k.github.io/molat](https://arnabchatterjee20k.github.io/molat/)**. Its pages live in [`site/`](site).

> [!NOTE]
> Molat is in early development. Nothing is published to npm yet; to try it, run it from this repository.

### How Molat works

- **Its own engine.** `@molat/engine` holds the document model, operations, transactions, undo history and commands. It has no DOM and no framework, so the same code runs in browsers, Node, Bun and workers.
- **Web components.** The editor UI (`<molat-toolbar>`, `<molat-slash-menu>`, `<molat-emoji-menu>`, `<molat-mention-menu>`, `<molat-bubble-menu>`, `<molat-link-popover>`, `<molat-table-menu>`, `<molat-find-bar>`, `<molat-block-menu>`, `<molat-math-popover>`) is built on [ui-sdk](https://ui-sdk.dev). Custom elements work in plain HTML and inside any framework, so there are no per-framework wrapper packages.
- **Built for agents.** Every block has a stable ID, every change is a transaction attributed to an actor, and undo is per actor: undoing your own edits leaves what an agent wrote in place.
- **Collaboration and offline.** Documents sync through Yjs. Edits made offline are kept in IndexedDB and sent when the connection comes back, with one connection shared across tabs.
- **Your backend or ours.** The editor states what it needs from a backend as a few small contracts in `@molat/backend`. The goal is that you can use `molat-server` (Postgres and any S3-compatible store) or connect your own: Appwrite, a REST API, a server in Go, or nothing at all. `connectBackend` puts any of them behind the editor: see [Connect a backend](#connect-a-backend).

### Packages

| Package | What it does |
|---|---|
| [`@molat/engine`](packages/engine) | Document model, operations, commands and undo. No DOM. |
| [`@molat/view`](packages/view) | Renders a document to the DOM, maps the selection and handles input, including IME composition. |
| [`@molat/elements`](packages/elements) | The toolbar, menus and popovers as custom elements. |
| [`@molat/sync`](packages/sync) | Keeps a Molat document and a Yjs document in step, with presence and remote cursors, and connects a backend to the editor. |
| [`@molat/offline`](packages/offline) | Offline-first sync: IndexedDB storage and a reconnecting connection shared by every tab. |
| [`@molat/backend`](packages/backend) | Types for the backend contracts: documents, updates, presence, identity. |
| [`@molat/embeds`](packages/embeds) | Paste a link, get an embed: YouTube, tweets and more, with a server-side link preview handler. |
| [`@molat/convert`](packages/convert) | DOCX and ODT import and export, EPUB and PPTX export. |
| [`@molat/present`](packages/present) | Turns a document into slides, split at top-level headings and horizontal rules. |
| [`@molat/ai`](packages/ai) | Model providers with your own API key, encrypted key storage and usage budgets. |
| [`@molat/auth`](packages/auth) | OIDC and SAML sign-in, SCIM provisioning, roles for people and agents, an audit log. |
| [`molat-server`](apps/server) | Collaboration rooms with Postgres and S3-compatible storage. |

With `@molat/sync`, load Yjs with `import`, also in a CommonJS app (`await import("yjs")`). `require("yjs")` loads a second copy of it, and the first edit then fails.

## Run it locally

You need Node 22 or newer.

```bash
git clone https://github.com/ArnabChatterjee20k/molat.git
cd molat
npm install
npm run dev -w @molat/playground
```

The playground (http://localhost:5199, or [hosted](https://arnabchatterjee20k.github.io/molat/playground/)) opens on two editors side by side, each with its toolbar, bubble menu and slash menu, editing one document through Yjs: type in one and the other follows. `editing.html` is the bare view on the engine, which the browser tests use.

To use Molat in a project of your own, make its packages from the clone and install them there: [step 4 of the setup](site/setup.md#4-use-molat-in-your-own-project).

To run the collaboration server with Postgres and MinIO:

```bash
docker compose -f deploy/compose/docker-compose.yml up
```

Every port binds to `127.0.0.1` by default. Set `MOLAT_AUTH_SECRET` before you expose the server.

## Connect a backend

One call puts your backend behind `<molat-editor>`: it opens the document, sends or saves every edit, and makes the editor read-only for people who may not edit.

```ts
import "@molat/elements";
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

With no server, `const backend: Backend = { identity: { actor: { kind: "user", id: "me" } } }` keeps the document in the browser. [Connect a backend to the editor](docs/backend/connect.md) covers sync status, conflicts and closing, and [docs/backend](docs/backend/README.md) how to write a backend of your own.

## Give it to your coding agent

Paste [docs/agents.md](docs/agents.md) into your agent and it knows how to use Molat. Or point it at [llms.txt](https://arnabchatterjee20k.github.io/molat/llms.txt), which lists every docs page as Markdown, and [setup.md](https://arnabchatterjee20k.github.io/molat/setup.md), the setup steps with a check after each.

## Contributing

Work is tracked in [GitHub Issues](https://github.com/ArnabChatterjee20k/molat/issues). Read [AGENTS.md](AGENTS.md) before opening a pull request: it covers the hard rules, the package layout and how to run tests. The same file is what coding agents read when they work on this repo.

```bash
npm run typecheck
npx vitest run packages/engine
```

## License

No license has been chosen yet. Until one is added, all rights are reserved.
