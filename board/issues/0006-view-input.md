---
id: 6
title: View: render to DOM, selection mapping, input (EditContext + beforeinput, IME)
status: in-progress
owner: agent-view
branch: feat/view
---

## Goal
packages/view: turn a Doc into DOM, keep DOM selection and Molat Selection in step, and turn browser input into **named commands on an EditorController** (the contract), so it can be built now with a fake controller and wired to the real engine when issue 2 lands.

## Scope
- `mountView(element, controller, { schema renderers })`: render blocks with `data-block-id`, marks as semantic elements (strong, em, u, s, code, a, mark, sub, sup), atoms as non-editable inline elements. Re-render **only blocks whose content changed** (by id + identity), never the whole doc.
- Selection mapping both ways: DOM Range ↔ Point/Selection, including atoms, empty blocks, block (node) selection.
- Input: EditContext where `'EditContext' in window`, else contenteditable + `beforeinput` (preventDefault and translate inputType → controller.run: insertText, deleteContentBackward → deleteBackward, insertParagraph → splitBlock, insertLineBreak → insertHardBreak, formatBold → toggleMark bold, historyUndo → undo, insertFromPaste → paste with text/html + text/plain, …). Keyboard shortcuts map (Mod-b/i/u, Mod-z, Shift-Mod-z, Tab/Shift-Tab, Markdown input rules hooks).
- IME composition: never interfere during composition; on compositionend commit the composed text as one insertText. Android/Gboard quirk handling noted.
- `rectOf` implementation for selections and blocks; large docs: `content-visibility: auto` on top-level blocks.
- apps/playground (Vite) wiring view + fake controller for now; swap to the real engine when issue 2 merges.

## Done when
Unit tests (happy-dom) for rendering and selection mapping; **Playwright tests in Chromium, Firefox and WebKit** for typing, Enter, Backspace, bold shortcut, paste, and IME composition (simulated via CDP Input.imeSetComposition in Chromium); real output attached.
