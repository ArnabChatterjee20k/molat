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
- Vitest runs at most 2 workers locally and fails a test after 15 s (`vitest.config.ts`). Don't raise these. A synchronous infinite loop ignores that timeout, so wrap long commands in a shell timeout too.
- Property tests take `numRuns` from `propertyRuns()` in `test-support/property-runs.ts` (reads `MOLAT_PROPERTY_RUNS`, default 100; CI sets 1000). Never hard-code a count.
- Never leave a dev server, watcher or browser running. Stop every process you start before you hand back.
- Browser tests (once Playwright is added): Chromium only locally, one worker. Firefox and WebKit run in CI.
- A test that hangs is a bug: fix it, don't relaunch it.

TypeScript is strict, and imports use `.ts` extensions. Each package's `exports` points at `src/index.ts`, so there's no build step during development.

## Untrusted input

Documents, pastes, uploads, URLs, fetched pages and agent requests can come from anyone. Code that reads them must hold up against hostile input, not only typical input.

- **Bounded work.** Every parser, scanner and decoder runs in time and memory linear in its input, with a size cap. Watch for regexes that rescan from every start (`/<!--[\s\S]*?-->/` on text with no closing tag), parsers that are quadratic on unmatched delimiters, and recursion on nesting depth. Prefer one `indexOf` scan or an explicit stack.
- **Prove it with a test.** For each reader of untrusted text, add a test that feeds about 1 MB of the worst case you can think of (repeated openers, unmatched delimiters, deep nesting) and asserts it finishes in under a second and returns an error instead of throwing.
- **Decompression is bounded per entry and in total**, and stops as soon as output passes what was declared.
- **Links and images go through `isSafeLinkUrl` / `isSafeImageUrl`** from `@molat/engine`, in readers, writers and renderers, with character references decoded first.
- **Plain objects are not maps.** Look up names that come from input (part names, attribute names, ids) in a `Map` or `Object.create(null)`, so `constructor` or `__proto__` can't resolve to a built-in.
- **Server-side fetches** of user-supplied URLs resolve DNS themselves, refuse private, loopback, link-local and metadata addresses, connect to the address they checked, and re-check every redirect.

## Naming

Name things after what they are to their reader, not how they work. No `Helper`, `Utils`, `Manager`, `Data` or `Info`. Booleans read as facts (`isActive`, `docChanged`). Reuse terms already in the contract: block, inline, mark, atom, point, selection, operation, transaction, actor.
