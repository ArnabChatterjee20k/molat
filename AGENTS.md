# AGENTS.md: how to work in the Molat repo

Molat is a rich-text editing platform: our own editor engine, UI built from ui-sdk web components, real-time collaboration, and agent-first APIs. The product plan and the task board are kept outside git. The coordinator gives you their paths in your brief; read the plan sections your task touches before you start. Never commit them.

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
apps/server         molat-server: collaboration rooms, persistence (Postgres + MinIO/S3), REST, MCP
apps/playground     Vite app with every feature, for manual testing and demos
```

## Commands

```bash
npm install          # once
npm run typecheck    # tsc over every package
npm test             # vitest, all packages
npx vitest run packages/engine   # one package
```

### Machine limits (many agents share one 8-thread, 16 GB machine)

- Run one test command at a time, and only the narrowest one: `npx vitest run packages/<name>/test/<file>`. Leave the full suite to CI.
- Vitest is capped at 2 workers and 30 s per test (`vitest.config.ts`). Don't raise these.
- Property tests: keep `numRuns` at 200 or fewer locally. CI may run more through an env var.
- Never leave a dev server, watcher or browser running. Stop every process you start before you hand back.
- Playwright locally: Chromium only. Firefox and WebKit run in CI.
- Wrap long commands in a timeout. A test that hangs is a bug: fix it, don't relaunch it.

TypeScript is strict, and imports use `.ts` extensions. Each package's `exports` points at `src/index.ts`, so there's no build step during development.

## Naming

Name things after what they are to their reader, not how they work. No `Helper`, `Utils`, `Manager`, `Data` or `Info`. Booleans read as facts (`isActive`, `docChanged`). Reuse terms already in the contract: block, inline, mark, atom, point, selection, operation, transaction, actor.
