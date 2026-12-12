---
id: 3
title: Format: Markdown with block IDs, HTML, JSON
status: in-progress
owner: agent-format
branch: feat/format
---

## Goal
packages/format: convert a Doc to and from the formats agents and other tools use.

## Scope
- **Molat Markdown**: CommonMark + GFM (tables, task lists, strikethrough) where every block may carry its id. Write a short spec in packages/format/SPEC.md first; pick the id syntax that survives LLM round trips best and is invisible in normal Markdown renderers (recommendation to evaluate: a trailing `{#id}` attribute vs an HTML comment). Unknown marks/atoms round-trip losslessly (fallback syntax).
- `toMarkdown(doc, { ids })`, `fromMarkdown(text, schema)` (keeps ids when present, generates when missing).
- `toHTML(doc)` (semantic, data-block-id on every block), `fromHTML(html, schema)` (paste cleanup for Word, Google Docs, Notion: strip styles, map b/strong, i/em, spans with font-weight, etc.) - must run in Node, so take a parsed DOM-like input or use a small HTML parser dependency (justify it).
- JSON is the Doc itself; provide `validateDoc(doc, schema)`.

## Notes
Work against the contract types; packages/engine implementation is being built in parallel (issue 2). Use the block/mark names from issue 2's default schema. Don't depend on engine runtime functions that don't exist yet; small local helpers are fine.

## Done when
Round-trip tests (doc → md → doc equal, ids kept), golden-file tests for paste HTML samples (write realistic Word/Docs/Notion clipboard HTML fixtures by hand), typecheck and tests green.
