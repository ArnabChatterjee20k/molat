// Edits made directly (not as suggestions) inside blocks that are suggested new. Rejecting the new
// block removes what its suggestion added, so what a direct edit puts in it is told apart as it is made:
// the block then `holdsKept`, and suggested text in the block someone types in is marked as inserted.
import { peekBlock } from "./doc-index.ts";
import { contentLength } from "./inline.ts";
import type { Block, BlockId } from "./model.ts";
import type { Operation, Result } from "./operation.ts";
import { ok } from "./result.ts";
import { INSERTION_MARK } from "./review.ts";
import { addOperation } from "./state.ts";
import type { Draft } from "./state.ts";
import { holdKept, insertedAround, joinsFormerPlace, keepText, removedAround } from "./suggest.ts";
import type { BlockWithSuggestion } from "./suggest.ts";

/** Applies an edit made directly, and keeps what it puts in a suggested new block apart from that block's suggestion. */
export function addDirectEdit(d: Draft, op: Operation): Result {
  const view = d.run.view;
  // To look at before the next operation only: reading the content for keeps would make every edit copy it.
  const known = (id: unknown): Block | undefined => (typeof id === "string" ? peekBlock(view, id) : undefined);
  const around = (id: unknown): BlockWithSuggestion | undefined => (known(id) ? insertedAround(d, id as BlockId) : undefined);
  switch (op.type) {
    case "insert_inline": {
      const inserted = around(op.blockId);
      const applied = plain(d, op);
      if (!applied.ok || !inserted || op.inlines.length === 0) return applied;
      // Text that comes with an insertion mark is a suggestion itself.
      if (op.inlines.every((inline) => inline.marks?.some((mark) => mark.type === INSERTION_MARK))) return applied;
      return keepText(d, op.blockId, inserted, [{ from: op.offset, to: op.offset + contentLength(op.inlines) }]);
    }
    case "merge_block": {
      const removed = known(op.intoBlockId) ? removedAround(view, op.intoBlockId) : undefined;
      if (removed?.suggestion!.moved !== undefined && contentLength(known(op.blockId)?.content ?? []) > 0) return joinsFormerPlace(removed.id);
      const from = around(op.blockId);
      const inserted = around(op.intoBlockId);
      const start = contentLength(known(op.intoBlockId)?.content ?? []);
      const applied = plain(d, op);
      if (!applied.ok || !inserted || from?.suggestion!.suggestion === inserted.suggestion!.suggestion) return applied;
      const end = contentLength(known(op.intoBlockId)!.content!);
      return end > start ? keepText(d, op.intoBlockId, inserted, [{ from: start, to: end }]) : applied;
    }
    case "split_block": {
      // The second half of a suggested new block is new with it.
      const own = known(op.blockId)?.suggestion;
      const applied = plain(d, op);
      return applied.ok && own?.kind === "insert" ? plain(d, { type: "set_block", blockId: op.newBlockId, suggestion: own }) : applied;
    }
    case "insert_block": {
      const held = around(op.parentId) ? holdKept(d, op.parentId) : ok();
      return held.ok ? plain(d, op) : held;
    }
    case "move_block": {
      const from = around(op.blockId);
      const to = around(op.parentId);
      const held = to && (!from || from.suggestion!.holdsKept) ? holdKept(d, op.parentId) : ok();
      if (!held.ok) return held;
      const isMarked = known(op.blockId)?.suggestion !== undefined;
      const applied = plain(d, op);
      // A block that came with a suggested new one stays part of that suggestion.
      return applied.ok && from && from.id !== to?.id && !isMarked ? plain(d, { type: "set_block", blockId: op.blockId, suggestion: from.suggestion! }) : applied;
    }
    default:
      return plain(d, op);
  }
}

function plain(d: Draft, op: Operation): Result {
  const result = addOperation(d, op);
  return result.ok ? ok() : result;
}
