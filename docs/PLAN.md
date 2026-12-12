# Molat: product and engineering plan

**Status:** draft v0, 2026-12-12. Nothing is built yet. This is the plan the build agents work from.
**Goal:** a rich-text editing platform that matches every Tiptap feature, including the enterprise tier, and is better at three things: user experience, performance, and being used by AI agents, both when agents write code with it and when they edit documents through it.

---

## 0. Ground rules

1. **Nothing from Tiptap. Molat is entirely ours.** No code, packages, extensions, docs samples or API shapes from any Tiptap repository (MIT or Pro), and no ProseMirror, Tiptap's engine. Agents don't open, copy or install `@tiptap/*`, `@tiptap-pro/*`, `prosemirror-*` or Hocuspocus. We match what Tiptap's features *do* (the list in §2). How we build them, and the API, are designed from scratch.
1a. **ui-sdk as web components is the foundation.** Every surface is a custom element (`<molat-editor>`, `<molat-toolbar>`, …) built from ui-sdk behaviors and primitives. React, Vue, Svelte and Angular get thin wrappers on top. No framework is required.
2. **Name.** "Molat" (মলাট, Bengali for a book cover: the wrapper that protects what's inside). npm `molat` and the `@molat` scope were free on 2026-12-12. A trademark check is still needed before public launch (see §10).
3. **Engineering harness.** All work follows the engineering workflow: board issues, one PR per issue, red-to-green tests, the full definition of done, and reports only when state changes. It gets saved into the repo as `.claude/skills/engineering-workflow/SKILL.md` in phase 0.
4. **Design harness.** Every UI surface follows Emil Kowalski's design-engineering rules (the `emil-design-eng` skill). §6 turns those rules into concrete editor decisions.

---

## 1. What we're building on

| Layer | Choice | Why |
|---|---|---|
| Document model and editing engine | **Our own engine, `@molat/engine`**: a typed block tree (blocks hold inline runs and marks) with a schema, and transactions as plain data operations. Input comes through the browser's **EditContext API** where available, and `contenteditable` with `beforeinput` otherwise. | Owning the engine means the data model *is* the agent model (§4): block IDs, operations and version checks from the first day, not bolted on later. The engine is UI-free and runs in Node, Bun and workers. |
| Engine on ui-sdk | Editor chrome **and** in-editor interactions use ui-sdk behaviors: `createSelection`, `createRovingFocus`, `Shortcuts`, `createInlineEdit`, `bindDrag` / `createReorder` / `createTreeReorder` for blocks, `createCellRange` for tables, `createVirtualizer` for large documents, `createPopup` / `position` for menus, `createTypeahead` | One behavior library everywhere, so keyboard, focus and accessibility behave the same in the text and in the toolbar. |
| Real-time sync | **Yjs** (a general-purpose CRDT library, unrelated to Tiptap) bound to our block tree by our own binding, `@molat/sync`. The server uses Yjs (Node) or `yrs` (Rust). | Offline-first and proven. We write the binding ourselves. |
| UI | **ui-sdk as web components** (`@ui-sdk/core` primitives rendered as custom elements) | Unstyled behaviors and components (Toolbar, Trigger Menu, Command, Popover, Menu, Tooltip, Toast, Dialog, Drawer, Resizable, Tree, Color Picker, Combobox, Image Cropper, a virtualizer) **plus an agent bridge** (`createAgent` → `snapshot()` / `act()`, WebMCP). No other UI kit gives an agent a way to drive the UI directly. Web components work in any framework or none. |
| Storage | **Postgres** for metadata and ACLs, **S3-compatible object storage** for snapshots, assets and exports. **MinIO** is the self-host default; AWS S3, R2, GCS and Azure work through the same S3 API. | One storage design from a laptop to air-gapped enterprise installs. |
| Fan-out | **Redis or NATS** pub/sub between collaboration nodes | Lets the collaboration server scale horizontally. |
| AI | Provider-neutral adapter layer, **BYOK** (bring your own key) per workspace: Anthropic, OpenAI, Gemini, Mistral, Bedrock, Azure OpenAI, Ollama and vLLM (local) | Customers pay their own model costs. Local models cover air-gapped installs. |

**Phase 0 must check these ui-sdk risks** (from ui-sdk.dev, 2026-12-12):
- It's in **beta** ("APIs may still change").
- The React docs require **React 19**. ui-sdk says its primitives also render as Web Components, but nobody has read its web-component docs yet. The spike confirms the web-component path works with no React.
- The **license isn't stated** on the docs pages. The repo is `vercel-labs/ui`; verify the license there before we commit to it.
- It has **no rich-text component**. The editing engine is ours (above). ui-sdk provides its behaviors and the chrome.
- Mitigation: one package, `@molat/elements`, is the only place that imports `@ui-sdk/*`, so an API change touches one package.

**Browser risk:** EditContext is shipped in Chromium. Firefox and Safari support must be checked in the spike. Until they have it, those browsers use the `contenteditable` + `beforeinput` path, so both input paths get tested in CI on all three engines (Playwright). IME, spellcheck, mobile keyboards and screen readers are the hard parts of owning an engine, and each gets its own test suite.

---

## 2. Feature map, one to one (Tiptap → Molat)

The "Better" column is what turns parity into an advantage. ★ marks a headline differentiator.

### 2.1 Editor core and extensions (Tiptap: MIT)

| Tiptap | Molat | Better |
|---|---|---|
| Headless editor | `@molat/engine` (our own) and `<molat-editor>` | Fully typed commands, so agents get autocomplete and errors at compile time. Commands return a result (`{ok, error}`) instead of a bare boolean. Every command can run without a browser (Node, Bun, workers). |
| StarterKit | `@molat/starter` | Good defaults: Markdown shortcuts, smart paste and typography on by default. |
| Marks: bold, italic, underline, strike, code, highlight, link, subscript, superscript, ruby | Same | Link editing in a popover with previews, paste-a-URL-over-a-selection, autolink that doesn't misfire on code. |
| Text style: color, background, font family, font size, line height, align | Same | Values come from design tokens, not free-form CSS, so documents stay on-brand. |
| Blocks: paragraph, heading, blockquote, horizontal rule, hard break, details | Same, plus **callout**, **columns**, **toggle heading** | |
| Lists: bullet, ordered, task, keymap | Same | Lists can be reordered by dragging (ui-sdk `createTreeReorder`), and tab/shift-tab behave the way Google Docs users expect. |
| Tables: resize, merge, header row | Same | Cell-range selection (`createCellRange`), keyboard-first editing, sticky header, very large tables rendered virtually. |
| Code block, lowlight, math (LaTeX) | Same | Shiki highlighting in a web worker, so typing never blocks. Math renders with KaTeX in a worker. |
| Image, audio, YouTube, Twitch | Same, plus **file**, **video**, **generic embed (oEmbed)** | Images upload to S3 with presigned URLs; cropping uses ui-sdk Image Cropper; responsive srcset. |
| Emoji, mention | Same | Built on ui-sdk Trigger Menu, which handles `@`, `/` and `:` at the caret. |
| Bubble menu, floating menu, drag handle | `<molat-bubble-menu>`, `<molat-block-menu>`, `<molat-drag-handle>` | Built on ui-sdk Popover and Toolbar: one tab stop, arrow keys, positioned from the trigger (§6). |
| Dropcursor, gapcursor, focus, selection | Same | |
| Character count, find & replace, invisible characters, placeholder, typography, undo/redo | Same | Undo history per actor in collaboration and for agents (§4). Find and replace supports regex and works across the whole document through the API. |
| Table of contents, trailing node, unique ID | Same | ★ **Unique block IDs are on by default and stable.** Every block can be addressed, which agents need (§4). |
| File handler, paste handler (Word, Excel, Google Docs) | Same | A paste-cleaning test corpus with real Word, Docs, Notion and Confluence clipboard samples, checked in CI. |
| React, Vue, Svelte, vanilla JS | ★ **Web components first**: `<molat-editor>` works in plain HTML. Thin wrappers for React, Vue, Svelte and Angular (typed props and events only, no logic). | One implementation for every framework. A `<script>` tag is enough to start. |
| — | ★ **Slash command palette** built in (ui-sdk Command) | Tiptap only ships this inside paid templates. |
| — | ★ **Markdown as a first-class format**: lossless round trip, live Markdown shortcuts | Markdown is what agents read and write best. |

### 2.2 Collaboration and documents (Tiptap: paid)

| Tiptap | Molat | Better |
|---|---|---|
| Collaboration with Yjs, cursors, presence | `@molat/collab` client and `molat-server` | Cursor labels fade out when idle, and selection ranges are shown. Presence includes agents, shown with a distinct badge. |
| Hocuspocus server | `molat-server` (our own), one binary or Docker image | Horizontal scaling through Redis or NATS. Old Yjs updates are compacted into snapshots in S3. Health and metrics endpoints (OpenTelemetry). |
| Documents: JSON/HTML storage, REST API, webhooks, JSON patch | `molat-server` Documents API | ★ Every endpoint has a schema (OpenAPI), and the TypeScript and Python SDKs are generated from it. ★ Webhooks are signed and replayable, with a delivery log. |
| Snapshots and versioning | Same | Named versions, automatic versions, restore, and **branching** (a draft copy that merges back). |
| Synced content nodes, backend content injection | Same: transclusion and server-side writes | Server writes go through the same CRDT, so they never collide with live editors. |
| Compare and diff | Same | Diffs at the block level and the word level, shown as track-changes style marks. Any two versions can be compared. |
| Encryption at rest (tier unclear at Tiptap) | **All tiers**: object storage SSE (MinIO KES or a cloud KMS), and Postgres TDE where available | Encryption is never an upsell. |
| US/EU hosting, custom regions | Same | Self-hosting is the default story, not an enterprise exception. |

### 2.3 Review (Tiptap: paid add-on)

| Tiptap | Molat | Better |
|---|---|---|
| Comments: threads, REST, webhooks | Same | Comments stay anchored when text is edited (positions are stored in the CRDT). Resolve, reopen, @mentions, reactions, and a comment sidebar that stays out of the text's way. |
| Track changes | Same: suggestion mode, accept/reject per change or all at once, per author | ★ **Agent edits default to suggestions.** An AI change is a tracked change a person accepts. |

### 2.4 Pages and conversion (Tiptap: paid, beta)

| Tiptap | Molat | Better |
|---|---|---|
| Page layout: page sizes, margins, headers/footers, page numbers, footnotes and endnotes | `@molat/pages` | Layout runs in a worker, typing is never blocked by repagination, and only changed pages are re-laid-out. |
| Import: DOCX, Markdown | Same, plus **HTML, ODT, Google Docs (HTML export), Notion export, Confluence storage format** | |
| Export: DOCX, DOC, PDF, ODT, EPUB, Markdown | Same, plus **HTML, plain text, JSON**. RTF is a stretch goal. | PDF is printed from the paginated layout, so the PDF matches the screen. Conversion runs as a separate stateless worker that can scale on its own. |
| Comment round trip through DOCX | Same, plus **tracked changes round trip** through DOCX | |
| Conversion REST API | Same, plus **async jobs with webhooks** for big files | Every converter is tested against a golden-file corpus in CI. |

### 2.5 AI (Tiptap: paid add-on, beta)

| Tiptap | Molat | Better |
|---|---|---|
| Basic AI: autocomplete, commands, image generation | `@molat/ai` | ★ **BYOK on every tier**, including self-hosted. Keys are encrypted per workspace and can live in Vault or a KMS. |
| AI Toolkit for the client and server: read, insert, patch, suggestions | `@molat/ai` and `@molat/mcp` | ★ An MCP server is built in, so any agent (Claude Code, Cursor, custom agents) can edit documents with no glue code. Details in §4. |
| Adapters: Vercel AI SDK, LangChain, OpenAI, Anthropic, Mastra | Same, plus **MCP** and **WebMCP** | |
| "Shorthand" format to save tokens | ★ **The Molat block format**: Markdown plus block IDs (§4.2) | A published spec with its own tests, so token savings can be measured. |
| Streaming, batch, webhook-driven background AI | Same | Streamed edits land as suggestions block by block, so the person sees progress and can stop it partway. |
| Image generation | Same, through BYOK | Generated images go into the workspace's own S3/MinIO bucket. |
| — | **Local models**: Ollama and vLLM | Works fully air-gapped. |
| — | **AI usage metering per workspace** with budget caps | |

### 2.6 UI components and templates

| Tiptap | Molat | Better |
|---|---|---|
| Open-source UI components (React), CLI | `@molat/elements`: ui-sdk web components, and `npx molat add <component>` (copied into the app) | Everything is free and works in any framework. Styling uses `data-slot` and `data-*` state attributes and CSS parts, and works with Tailwind or plain CSS. |
| Simple editor template (free) | Free | |
| Notion-like template (paid) | **Free** | |
| Comments template (paid) | **Free** | |
| DOCX editor template (paid) | **Free** | |
| — | **Chat-plus-document template** (an agent and a person editing side by side) | Shows off the agent story. |

### 2.7 Enterprise

| Tiptap | Molat | Better |
|---|---|---|
| On-prem Docker images, private registry | Same, plus a **Helm chart** and **`docker compose up`** that brings up Postgres, MinIO, Redis, the server and the converter | One command to a working install. |
| Dedicated cloud with high availability | Same | |
| SOC 2 Type II, GDPR, HIPAA BAA | The goal is the same. Phase 4 builds the controls; certification is a business process, not code. | |
| SSO, SAML, SCIM (**not mentioned on Tiptap's site**) | ★ **OIDC and SAML SSO, SCIM provisioning** | Something Tiptap doesn't advertise. |
| — | ★ **Audit log** for every human and agent edit, exportable to a SIEM | |
| — | ★ **RBAC with per-document roles**, including **agent principals** with scoped permissions (§4.4) | |
| Support SLAs, LTS | Same (business side) | |
| Log retention by tier | Configurable when self-hosted | |

---

## 3. Performance plan

These are **targets** we hold ourselves to and measure. They are not measured results yet. `bench/` builds the harness in phase 0, and CI fails when a number regresses by more than 5%.

| Area | Known pain in ProseMirror/Tiptap-style editors | Molat approach | Target |
|---|---|---|---|
| Framework re-renders | Editor state in React state makes the whole tree re-render on every transaction | No framework in the engine or elements. Elements subscribe to narrow signals and update only the DOM that changed. Framework wrappers forward events and nothing else. | 0 toolbar DOM writes per keystroke unless its state changed |
| Block rendering | Framework node views are slow when there are thousands of them | Each block renders itself to DOM. Only changed blocks re-render, identified by block ID. Custom blocks are custom elements. | |
| Big documents | Typing slows down beyond about 100k words | ui-sdk `createVirtualizer` plus `content-visibility: auto` for blocks off screen, and incremental decorations | Keystroke JS time under 8 ms at p95 on a 200k-word document (mid-range laptop) |
| Bundle | Many extensions, unclear tree-shaking | One entry point per extension, `sideEffects: false`, a size-limit check in CI | Core plus starter kit under 45 KB gzipped |
| Syntax highlighting and math | Run on the main thread | Web worker | |
| Collaboration server | One Node process per document room | Rooms spread across nodes, updates batched, snapshots compacted to S3 | 10k concurrent connections per node; join-to-first-render under 150 ms on a warm cache |
| Cold load of big documents | Whole Yjs history replayed | Load from the latest snapshot plus the updates since it | |
| Conversion | Blocks the API process | Stateless worker pool, streaming parsers | A 300-page DOCX imported in under 5 s |

---

## 4. Agent-first design (the main differentiator)

Agents are now both the **developers** using the SDK and the **users** editing documents. We design for both.

### 4.1 For agents writing code (developer experience)

- **`llms.txt` and per-package Markdown docs** inside each npm package, the same pattern ui-sdk uses.
- **A Molat skill** (`npx skills add molat`) that teaches an agent how to install and use the SDK and its conventions.
- **Types that make wrong code fail to compile**: typed schema, typed commands, typed node attributes.
- **Errors that say how to fix them**: every error has a code, a one-line cause, and a fix, with a link to the docs.
- **`molat` CLI** that prints JSON on request (`--json`): `init`, `add`, `doc get/patch`, `convert`, `snapshot`, `bench`, `doctor`.
- **Headless test kit**: `createTestEditor()` runs in Node, takes Markdown in and gives Markdown or JSON out, and supports snapshot assertions. An agent can check its own work without a browser.
- **Example apps that build and pass in CI**, so agents can copy them and they work.

### 4.2 For agents editing documents

- **The Molat block format**: Markdown with a stable ID on every block, for example `<!-- b:7f3a -->` or `{#7f3a}`. Agents read and write a format they already know, and every block can still be addressed. It's checked with round-trip tests.
- **Operations** (the same over MCP, REST, the SDK and WebMCP): `read(range|blockIds, format)`, `search(query)`, `insert(after, content)`, `replace(blockId, content)`, `patch(blockId, find, replace)`, `move`, `delete`, `comment(blockId, text)`, `suggest(...)`, `applyTemplate`.
- **Edits fail safely**: each operation carries the document version it was based on. If the target block changed since then, the operation is rejected with the current content, so the agent can retry instead of corrupting the document.
- **Suggestions by default**: agent writes land as tracked changes unless the agent's role allows direct edits.
- **Dry run**: every operation can return the diff without applying it.
- **Undo per actor**: undoing "what the agent did" doesn't touch what people did.
- **Provenance**: each change records who made it (person or agent), the model, and the prompt or run ID, viewable in the audit log.

### 4.3 How agents connect

| Surface | Use |
|---|---|
| **MCP server** (`molat-server --mcp`, or the `@molat/mcp` stdio package) | Claude Code, Cursor and custom agents editing documents on the server |
| **WebMCP** through ui-sdk | An agent built into the browser using the open editor and its UI |
| **ui-sdk `createAgent` bridge** | Agents driving toolbar, menus and dialogs through `snapshot()` / `act()` instead of clicking on screenshots. ui-sdk's own benchmark (self-reported) shows far fewer tool calls than browser automation. We re-run it on the editor. |
| **REST and webhooks** | Background jobs and pipelines |

### 4.4 Agent permissions
- An agent is a **principal**, like a user, with roles: `read`, `comment`, `suggest`, `edit`. The default is `suggest`.
- Its scope can be limited to certain documents, a folder, or a time window, with rate and token budgets.
- An `allow` callback in the client (ui-sdk supports this) lets the app approve sensitive actions as they happen.

---

## 5. Architecture and repo layout

A monorepo using pnpm workspaces and Turborepo.

```
molat/
  packages/
    engine/          @molat/engine: block tree, schema, operations, commands, input (EditContext / beforeinput). No DOM-framework, no UI.
    starter/         @molat/starter
    extensions/*     one package per extension (tables, math, mention, …)
    elements/        @molat/elements: <molat-editor>, toolbar, menus, the only package that imports @ui-sdk/*
    wrappers/        @molat/react, /vue, /svelte, /angular: thin typed wrappers around the elements
    sync/            @molat/sync: our Yjs ↔ block-tree binding, presence
    collab/          @molat/collab: comments, suggestions
    pages/           @molat/pages: layout engine (worker)
    convert/         @molat/convert: DOCX/ODT/PDF/MD/HTML/EPUB (worker)
    ai/              @molat/ai: provider adapters, BYOK, streaming suggestions
    mcp/             @molat/mcp: MCP server (stdio and HTTP)
    blocks-format/   the Molat block format: spec, parser, serializer
    test-kit/        createTestEditor, fixtures, paste corpus
    cli/             molat CLI
    sdk-ts/ sdk-py/  generated from OpenAPI
  apps/
    server/          molat-server: collaboration, Documents API, auth, webhooks, MCP
    convert-worker/  conversion workers
    playground/      demo app with every feature
    docs/            documentation site with live examples (Sonner principle 6)
  deploy/
    compose/         docker compose: Postgres, MinIO, Redis, server, converter, Ollama (optional)
    helm/
  bench/             performance harness (§3)
  .claude/skills/    engineering-workflow, emil-design-eng conventions
  AGENTS.md
```

---

## 6. UX: design-engineering decisions (from `emil-design-eng`)

| Surface | Decision | Why |
|---|---|---|
| Slash menu, mention menu, command palette | **No open or close animation** | Opened from the keyboard and used hundreds of times a day. Animation makes it feel slow. |
| Keyboard formatting (⌘B and the like) | Instant, no transition | Never animate keyboard-initiated actions. |
| Bubble menu | Scales from 0.97 with opacity, **origin at the selection**, 150 ms `cubic-bezier(0.23,1,0.32,1)`, exit faster than enter | Popovers should grow from what triggered them. |
| Toolbar tooltips | Delay the first one; **later ones appear instantly** with no animation | The toolbar feels faster without accidental tooltips. |
| Toolbar buttons | `:active { transform: scale(0.97) }`, 160 ms ease-out | Pressing feels answered. |
| Hover effects | Only inside `@media (hover:hover) and (pointer:fine)` | Avoids false hovers on touch screens. |
| Block drag handle | Pointer capture, ignore extra touch points, friction at the edges, drop indicator follows on the compositor | Dragging stays smooth and never jumps. |
| Remote cursors | Move with `transform` only; labels fade after 1.5 s idle; never shift the layout | Collaboration shouldn't move your text around. |
| Comments sidebar and track-changes bar | `transform`/`opacity` only; animate only when opened by a click, not when typed into | |
| Toasts (saved, exported, AI done) | Sonner-style: 400 ms `ease`, swipe to dismiss with momentum, timers pause when the tab is hidden | |
| AI streaming | Suggestions fade in block by block (opacity only), with a visible Stop button | Progress you can see and interrupt. |
| Reduced motion | Keep opacity and color changes, remove movement | |
| Animation code | Transitions, never `transition: all`, no `scale(0)`, no `ease-in` | |
| Layout shift | Zero shift on load, on collaborator join, on a resolved comment, on an image upload (reserved aspect ratio) | Use the `fix-layout-shift` skill from the same plugin. |
| Defaults | Ship looking finished with no configuration | Good defaults matter more than options. |

Every UI PR is reviewed against the checklist in that skill, and the review is posted as a Before / After / Why table.

---

## 7. Phases

Each bullet becomes a board issue (one issue, one PR), split into sub-issues where marked.

### Phase 0: foundations (week 1)
- Decide the open questions in §10.
- Create the repo, the GitHub Project board, CI (typecheck, lint, test, size-limit, bench), and `AGENTS.md`. Save the engineering workflow skill into the repo.
- **Spike: verify ui-sdk's license, confirm its web-component path needs no React, and build a minimal `<molat-editor>`** (paragraphs, bold, undo, a ui-sdk toolbar and slash menu) on our own engine, with EditContext in Chromium and `beforeinput` in Firefox and Safari, including IME input. This decides go or no-go for the foundation.
- `bench/` harness with a 200k-word fixture and a typing-latency measure.
- `test-kit` with Markdown in and out.

### Phase 1: the editor at MIT parity, plus our wins (weeks 2–5)
- `@molat/engine`: block tree, schema, operations, selection, undo history, clipboard, typed commands, unique block IDs (sub-issues per area). Input suites for IME, spellcheck, mobile keyboards and screen readers.
- The full extension list from §2.1 (one sub-issue per extension group).
- `@molat/elements`: `<molat-editor>`, bubble menu, block menu, slash command, drag handle, link popover, table controls. Wrappers for React, Vue, Svelte and Angular.
- The Molat block format spec, and lossless Markdown.
- Paste corpus.
- Playground and docs site v0.
- Templates: Simple and Notion-like.

### Phase 2: collaboration, documents and review (weeks 4–9)
- `molat-server`: Yjs rooms, auth hook, Postgres and MinIO persistence, snapshot compaction, Redis fan-out.
- Documents REST API with OpenAPI, signed webhooks, and generated SDKs.
- Versions, restore, compare, branching.
- Comments (anchored, threads, REST, webhooks).
- Track changes (suggestion mode).
- `docker compose up` for a full self-hosted stack.

### Phase 3: agents and AI (weeks 6–11, overlapping phase 2)
- `@molat/mcp` with the operations from §4.2, version-checked edits, and dry run.
- Agent principals and roles, undo per actor, provenance.
- `@molat/ai`: BYOK store, adapters (Anthropic, OpenAI, Gemini, Mistral, Bedrock, Azure, Ollama, vLLM), streaming suggestions, metering.
- ui-sdk `createAgent` bridge and WebMCP. Re-run ui-sdk's agent benchmark on the editor.
- `llms.txt`, the Molat skill, the CLI with `--json`.
- Template: chat plus document.

### Phase 4: pages, conversion and enterprise (weeks 9–16)
- `@molat/pages`: layout in a worker, headers and footers, footnotes.
- `@molat/convert`: DOCX in and out (with comments and tracked changes), PDF from the page layout, ODT, EPUB, Markdown, HTML, plus the Notion and Confluence importers, all tested against golden files.
- SSO (OIDC and SAML), SCIM, RBAC, audit log, KMS and Vault for keys, Helm chart, air-gapped mode.
- Templates: DOCX editor, Comments.

### Phase 5: hardening
- Load tests at the §3 targets, a security review, an accessibility audit (WCAG 2.2 AA), and fuzzing of document operations and CRDT merges.

---

## 8. How the agents run this ("mega cooking")

- **The coordinator** (main session) owns the board, the briefs, PR monitoring and merges into stack parents. Only the user merges to `main`.
- **Work streams that run in parallel**, each with its own git worktree and agent: **A** core and extensions, **B** UI and design, **C** server and storage, **D** agents and AI, **E** conversion and pages, **F** DX, docs and benchmarks.
- Every brief has: issue link, goal, what's ruled out, worktree and branch, definition of done, disclosure rules, no force-push, co-author line, hand-back format (workflow §1).
- Review: the `agent-reviewer` skill on every PR, plus `emil-design-eng` on UI PRs.
- **The order that respects dependencies:** spike → core → (UI ∥ server) → (collab review ∥ MCP/AI) → pages and conversion → enterprise.

---

## 9. Wins at a glance

1. **Agent-native**: MCP, WebMCP, the ui-sdk agent bridge, a block format, version-checked edits, suggestions by default, undo per actor, provenance. Tiptap's AI Toolkit is a paid beta add-on.
2. **BYOK and local models on every tier**, with MinIO and S3 storage everywhere.
3. **SSO, SCIM, audit log and agent RBAC**, which Tiptap doesn't advertise.
4. **Encryption at rest on every tier.**
5. **Templates and UI components free.**
6. **Faster**: React kept out of the typing path, workers for highlighting, layout and conversion, virtual rendering of large documents, CI budgets on bundle size and latency.
7. **Better developer experience**: typed commands, errors that say how to fix them, a headless test kit, a JSON CLI, generated SDKs, `docker compose up`.
8. **More formats**: HTML, Notion and Confluence import, tracked changes through DOCX, async conversion jobs.
9. **Polish**: interactions built to the Emil rules, so they feel right without anyone noticing why.
10. **Framework-free**: web components built on ui-sdk work in any stack, or with a single `<script>` tag.
11. **Entirely ours**: our own engine, sync binding and server, with nothing taken from Tiptap or ProseMirror. We own every decision. (Importing a Tiptap document's JSON is a data-format importer we write ourselves, an optional nice-to-have for phase 4.)

---

## 10. Decisions needed from you (with the default we'll take)

| # | Question | Recommendation and default |
|---|---|---|
| 1 | **License and business model** | **Open core**: the editor, UI, templates and MCP under MIT; the server under AGPL or a commercial license; enterprise features (SSO, SCIM, audit, HA) under a commercial license. Default: this. |
| 2 | **Name** | Decided: **Molat**. Before going public: claim the `@molat` npm org and a domain (molat.dev), and run a trademark check. |
| 3 | **Frameworks at launch** | Decided: web components on ui-sdk, with thin wrappers for React, Vue, Svelte and Angular. |
| 4 | **GitHub org and repo for the board** | Decided: no org for now. Private repo `ArnabChatterjee20k/molat` and a project board on the personal account. It can move to an org later (GitHub redirects old URLs). |
| 5 | **Hosted cloud or self-host first** | Self-host first (compose and Helm). A hosted cloud comes later. |
| 6 | **Server language** | TypeScript (Node or Bun) on Yjs to start, with the `yrs` (Rust) core as a later optimization if benchmarks call for it. |
| 7 | **Reviewer bots** | The workflow names Hansi and Tenki (Appwrite's). Default: use the `agent-reviewer` skill and the CodeRabbit or Claude GitHub app, unless you want those bots. |
