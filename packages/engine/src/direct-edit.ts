// Edits made directly (not as suggestions) inside blocks that are suggested new. Rejecting the new
// block removes what its suggestion added, so what a direct edit puts in it is told apart as it is made:
// the block then `holdsKept`, and suggested text in the block someone types in is marked as inserted.
import { blockOf, placeOf } from "./doc-index.ts";
import { contentLength, inlineLength } from "./inline.ts";
import type { Attrs, Block, BlockId } from "./model.ts";
import type { Operation, Result } from "./operation.ts";
import { ok } from "./result.ts";
import { INSERTION_MARK } from "./review.ts";
import { addOperation } from "./state.ts";
import type { Draft } from "./state.ts";
import { holdKept, insertedAround } from "./suggest.ts";

/** Applies an edit made directly, and keeps what it puts in a suggested new block apart from that block's suggestion. */
export function addDirectEdit(d: Draft, op: Operation): Result {
  const view = d.run.view;
  const known = (id: unknown): Block | undefined => (typeof id === "string" ? blockOf(view, id) : undefined);
  const around = (id: unknown): Block | undefined => (known(id) ? insertedAround(d, id as BlockId) : undefined);
  switch (op.type) {
    case "insert_inline": {
      const inserted = around(op.blockId);
      const applied = plain(d, op);
      if (!applied.ok || !inserted || op.inlines.length === 0) return applied;
      // Text that comes with an insertion mark is a suggestion itself.
      if (op.inlines.every((inline) => inline.marks?.some((mark) => mark.type === INSERTION_MARK))) return applied;
      return keepText(d, op.blockId, inserted, op.offset, op.offset + contentLength(op.inlines));
    }
    case "merge_block": {
      const from = around(op.blockId);
      const inserted = around(op.intoBlockId);
      const start = contentLength(known(op.intoBlockId)?.content ?? []);
      const applied = plain(d, op);
      if (!applied.ok || !inserted || from?.suggestion!.suggestion === inserted.suggestion!.suggestion) return applied;
      const end = contentLength(known(op.intoBlockId)!.content!);
      return end > start ? keepText(d, op.intoBlockId, inserted, start, end) : applied;
    }
    case "split_block": {
      // The second half of a suggested new block is new with it.
      const own = known(op.blockId)?.suggestion;
      const applied = plain(d, op);
      return applied.ok && own?.kind === "insert" ? plain(d, { type: "set_block", blockId: op.newBlockId, suggestion: own }) : applied;
    }
    case "insert_block": {
      const inserted = around(op.parentId);
      const held = inserted ? holdKept(d, inserted) : ok();
      return held.ok ? plain(d, op) : held;
    }
    case "move_block": {
      const from = around(op.blockId);
      const to = around(op.parentId);
      const held = to && (!from || from.suggestion!.holdsKept) ? holdKept(d, to) : ok();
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

/** The text at [from, to) of a block that is new with `inserted` was put there directly: the rest becomes inserted text of that suggestion, and the block itself is kept. */
function keepText(d: Draft, id: BlockId, inserted: Block, from: number, to: number): Result {
  const { suggestion, author } = inserted.suggestion!;
  const mark = { type: INSERTION_MARK, attrs: { suggestion, author: author as unknown as Attrs } };
  // The stretches around it that no insertion covers yet.
  const stretches: { from: number; to: number }[] = [];
  let at = 0;
  for (const inline of blockOf(d.run.view, id)!.content!) {
    const end = at + inlineLength(inline);
    if (!inline.marks?.some((own) => own.type === INSERTION_MARK)) {
      for (const [start, stop] of [[at, Math.min(end, from)], [Math.max(at, to), end]] as const) {
        const last = stretches[stretches.length - 1];
        if (start >= stop) continue;
        if (last?.to === start) last.to = stop;
        else stretches.push({ from: start, to: stop });
      }
    }
    at = end;
  }
  // A schema without the mark can't tell the two apart: all of it is kept.
  if (d.state.schema.marks.has(INSERTION_MARK)) {
    for (const stretch of stretches) {
      const marked = plain(d, { type: "add_mark", blockId: id, ...stretch, mark });
      if (!marked.ok) return marked;
    }
  }
  const parentId = placeOf(d.run.view, id)!.parentId;
  const outer = inserted.id !== id ? inserted : parentId === null ? undefined : insertedAround(d, parentId);
  const held = outer ? holdKept(d, outer) : ok();
  if (!held.ok) return held;
  // Someone else's suggestion on it says that it isn't new.
  return blockOf(d.run.view, id)!.suggestion?.kind === "insert" ? plain(d, { type: "set_block", blockId: id, suggestion: null }) : ok();
}
