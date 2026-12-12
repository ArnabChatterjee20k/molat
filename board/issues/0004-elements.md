---
id: 4
title: Elements: <molat-editor> chrome on @ui-sdk/web
status: in-progress
owner: agent-elements
branch: feat/elements
---

## Goal
packages/elements: the editor's UI as custom elements built from @ui-sdk/web, driven only by the EditorController interface.

## Scope
- `<molat-toolbar>` (ui-toolbar: bold/italic/underline/strike/code toggles, heading select, lists, link, undo/redo; state from isActive/can).
- `<molat-bubble-menu>` (popover anchored to the selection rect, appears on non-empty text selection).
- `<molat-slash-menu>` (trigger-menu on `/` at the caret: filterable list of block types, keyboard first, **no open/close animation**).
- `<molat-link-popover>` (edit/remove/open link).
- A default stylesheet (packages/elements/styles.css) following docs/PLAN.md §6: custom ease-out curve, 150 ms bubble menu from 0.97 scale with transform-origin at the trigger, instant tooltips after the first, :active scale(0.97), hover gated by (hover:hover) and (pointer:fine), reduced-motion respected, only transform/opacity animated.
- `createFakeController()` in test/ for tests and the demo.

## Done when
Elements register, react to controller changes, and call the right commands: tests in happy-dom (or Playwright if ui-sdk needs a real browser; justify). A small demo page (packages/elements/demo/index.html) using the fake controller. Emil design review posted on the PR.
