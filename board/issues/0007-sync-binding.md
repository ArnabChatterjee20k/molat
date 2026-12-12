---
id: 7
title: Sync: Yjs binding for the block tree, presence, remote cursors
status: in-progress
owner: agent-sync
branch: feat/sync
---

## Goal
packages/sync: keep a Molat Doc and a Y.Doc in step both ways, using only the contract types (operations in, operations out).

## Scope
- Y.Doc layout designed for block ids: `blocks: Y.Map<BlockId, Y.Map>` holding type, attrs, parent, a fractional-index `order` key, and content as Y.Text with formatting attributes for marks and embeds for atoms. Document it in packages/sync/LAYOUT.md.
- `applyOperationsToYDoc(ydoc, ops, origin)` and `operationsFromYEvents(events)` → Operation[] so remote changes become normal transactions (addToHistory: false).
- Concurrent edge cases with tests: both sides edit the same text, one deletes a block the other edits, concurrent moves (no cycles, no lost blocks), concurrent split + type, order-key collisions.
- Presence via y-protocols awareness: actor, selection as Points (by block id, so it survives edits), colour; agent actors flagged.

## Done when
Convergence tests: random concurrent op sequences on 2-3 Y.Docs synced in memory always converge to the same Molat Doc, and that Doc is valid for the schema. Typecheck and tests green.
