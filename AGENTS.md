# AGENTS.md: how to work in the Molat repo

Molat is a rich-text editing platform: our own editor engine, UI built from ui-sdk web components, real-time collaboration, and agent-first APIs. Work is tracked in this repo's GitHub Issues. The product plan is kept outside git; the coordinator gives you its path in your brief. Read the plan sections your task touches before you start, and never commit it.

## Hard rules

1. **Nothing from Tiptap or ProseMirror.** Don't install, open, copy or adapt `@tiptap/*`, `@tiptap-pro/*`, `prosemirror-*`, Hocuspocus, or code samples from their docs. Design from what a feature has to do. Other libraries (Yjs, ui-sdk, Vite, Vitest) are fine.
2. **UI is ui-sdk web components.** Only `packages/elements` imports `@ui-sdk/*`. Before using ui-sdk, read `node_modules/@ui-sdk/web/docs/llms.txt`, then the page for each component you use (`docs/components/<name>.md`). To build a new component from behaviors, search `node_modules/@ui-sdk/web/docs/core.md` by heading and read `rendering.md`.
3. **The engine has no DOM and no framework.** `packages/engine` runs in Node, Bun, workers and browsers. Anything that touches the DOM goes in `packages/view` or `packages/elements`.
4. **The contract is in `packages/engine/src/{model,operation,schema,editor-state}.ts`.** If you need to change it, say so in your PR under "Interfaces" and explain why. Don't change it quietly.
5. **Follow the engineering workflow** in `.claude/skills/engineering-workflow/SKILL.md`: one issue, one branch, one PR, tests with every change, red → green for every bug fix.
6. **UI follows Emil Kowalski's design-engineering rules**: no animation on keyboard-triggered UI, popovers grow from their trigger, animate only `transform` and `opacity`, never `transition: all`, honor `prefers-reduced-motion`.

## Layout

```
packages/engine     document model, schema, operations, transactions, history, commands (no DOM)
packages/format     Markdown with block IDs, HTML and JSON, parsing and serializing
packages/view       renders a Doc to the DOM, maps selection, handles input (EditContext / beforeinput)
packages/elements   <molat-editor> and the toolbar, menus and popovers built on @ui-sdk/web
packages/sync       Yjs ↔ document binding, presence
packages/present    presentation mode: document → slides (no DOM)
packages/backend    what the editor needs from a backend: small optional contracts (types plus BackendError; rules in docs/backend/)
packages/backend-conformance  Vitest kit that checks an adapter against those rules, plus an in-memory reference backend
packages/backend-molat        the contracts over molat-server's WebSocket
packages/backend-git          the document store over a local Git working tree: one Markdown file per document, one commit per save
apps/server         molat-server: collaboration rooms, persistence (Postgres + MinIO/S3), REST, MCP
apps/playground     Vite app with every feature, for manual testing and demos
```

## Commands

```bash
npm install          # once
npm run typecheck    # tsc over every package
npm test             # vitest, all packages
npx vitest run packages/engine   # one package
npm run check:release   # packs every package and uses it in new Node, Bun, Vite and Next.js apps (about 30 s)
```

### Machine limits (many agents share one 8-thread, 16 GB machine)

- Run one test command at a time, and only the narrowest one: `npx vitest run packages/<name>/test/<file>`. Leave the full suite to CI.
- Vitest runs at most 2 workers locally and fails a test after 15 s (`vitest.config.ts`). Don't raise these. A synchronous infinite loop ignores that timeout, so wrap long commands in a shell timeout too.
- Property tests take `numRuns` from `propertyRuns()` in `test-support/property-runs.ts` (reads `MOLAT_PROPERTY_RUNS`, default 100; CI sets 1000). Never hard-code a count.
- Never leave a dev server, watcher or browser running. Stop every process you start before you hand back.
- Browser tests: Chromium only, one worker locally. Firefox and WebKit are off for now (#439); `MOLAT_E2E_ALL_ENGINES=1` turns them back on.
- A test that hangs is a bug: fix it, don't relaunch it.
- Never use `git stash`: every worktree shares one stash list, so another agent's `pop` can take your work. Commit work in progress to your own branch instead.
- Worktrees and scratch clones often link `node_modules` to the main checkout's with a junction, and that install links `@molat/*` back into the main checkout's `packages/`. Deleting through the link (a glob like `node_modules/*`, or a tool that follows junctions) wipes both, which has happened here. Before deleting such a folder, remove the link itself: `unlink <link>` in Git Bash, `cmd /c rmdir "<backslash path>"` in PowerShell (not `Remove-Item`, which prompts in PowerShell 5.1). Check with `ls` that it's gone, then delete the folder, then confirm `git -C <main checkout> status --short` shows no deletions.

TypeScript is strict, and imports use `.ts` extensions. Each package's `exports` points at `src/index.ts`, so there's no build step during development. Published packages are built: `test-support/release/pack.ts` compiles them and packs copies that point at `dist/`. All packages share one version, ask for each other as `"*"`, and take `yjs` as a peer dependency (`test-support/release.test.ts` checks this).

## Untrusted input

Documents, pastes, uploads, URLs, fetched pages and agent requests can come from anyone. Code that reads them must hold up against hostile input, not only typical input.

- **Bounded work.** Every parser, scanner and decoder runs in time and memory linear in its input, with a size cap. Common traps:
  - a lazy regex that runs to a closing tag (`/<!--[\s\S]*?-->/g`) on text with many openers and no closer rescans to the end from every opener;
  - an `indexOf` loop does the same unless it stops at the first missing closer;
  - parsers that are quadratic on unmatched delimiters (`*`, `_`, `[`): pre-scan and cap them before parsing;
  - recursion on nesting depth: use an explicit stack and cap the depth (`too_deep`).
- **Prove it with a test.** For each reader of untrusted text, feed a few hundred KB of the worst case you can think of (repeated openers, unmatched delimiters, deep nesting). Time the fastest of three runs after one warm-up (`timeFastest`) against `timeBudgetMs()` from `test-support/time-budget.ts` (500 ms in CI, 2000 ms locally). It must finish within budget and, if it fails, fail with the package's own error, never an unexpected throw such as a stack overflow, a stray `TypeError` or running out of memory.
- **Archives:** cap the number of entries and the total and per-entry output, stop decompressing as soon as output passes what was declared, and read the archive index exactly the way the decompressor does.
- **XML:** refuse or skip `DOCTYPE`, and never expand custom or external entities.
- **JSON** that arrives over REST, MCP or sync: cap size and nesting depth before using it.
- **Links and images** go through `isSafeLinkUrl` / `isSafeImageUrl` from `@molat/engine`, in readers, writers and renderers, with character references decoded first.
- **Plain objects are not maps.** Look up names that come from input (part names, attribute names, ids) in a `Map` or `Object.create(null)`, so `constructor` or `__proto__` can't resolve to a built-in.
- **Server-side fetches** of user-supplied URLs use one shared fetcher (`fetchPublic` in `@molat/embeds`, once it lands). It allows only http and https without credentials, on ports 80 and 443; resolves DNS itself and requires every resolved address to be public (no private, loopback, link-local, CGNAT, multicast, reserved, `0.0.0.0/8` or metadata addresses, including IPv4 written in IPv6 form); connects to the address it checked; re-checks every redirect; and enforces a deadline and a body size cap.

## Naming

Name things after what they are to their reader, not how they work. No `Helper`, `Utils`, `Manager`, `Data` or `Info`. Booleans read as facts (`isActive`, `docChanged`). Reuse terms already in the contract: block, inline, mark, atom, point, selection, operation, transaction, actor.
