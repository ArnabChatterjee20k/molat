---
id: 2
title: Engine: schema, operations, transactions, history, core commands
status: in-progress
owner: agent-engine
branch: feat/engine-core
---

## Goal
Implement the contract in packages/engine/src: a working, DOM-free editor core.

## Scope
- `createSchema(spec)` with validation, and `defaultSchema`: paragraph, heading (level 1-6), blockquote, bullet_list, ordered_list, list_item, task_list, task_item (checked), code_block (language), horizontal_rule, image (src, alt, width, height); marks bold, italic, underline, strike, code, link (href), highlight (color), subscript, superscript; atoms hard_break, mention (id, label).
- Block id generation (short, random, collision-checked), doc creation, lookup by id (index kept in step with the tree), point validation.
- `applyOperation` / `invertOperation` for every Operation type; invert fills the `removed`/`previous`/`from` fields. Text runs are normalized (adjacent runs with equal marks merge; empty runs dropped).
- `EditorState` (doc, selection, version) and `applyTransaction` returning Result; schema violations and version conflicts are errors with code + fix; selection is mapped through ops.
- History: undo/redo **per actor**, with typing grouped into one step (by time and by contiguous insert).
- Commands (named, typed, return Result, have a `can` form): insertText, deleteBackward, deleteForward, deleteSelection, splitBlock (Enter), joinBackward/joinForward, toggleMark, setMark/removeMark, setBlockType, toggleList, indent/outdent list items, insertHardBreak, insertAtom, selectAll, undo, redo.
- A headless `createEditor({ schema, doc, actor })` that implements EditorController except `rectOf`/`focus` (return null / no-op).

## Done when
Every op round-trips (apply then invert gives the original doc), property-based tests with random op sequences, command tests written as before/after documents, typecheck and tests green.
