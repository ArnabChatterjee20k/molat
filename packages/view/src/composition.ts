import type { BlockId, Operation } from "@molat/engine";
import { inlineLength } from "./render.ts";

/** Where composed text goes: it replaces `from..to` of a text block. */
export interface CompositionRange {
  readonly blockId: BlockId;
  readonly from: number;
  readonly to: number;
}

/** A position after `length` units were removed at `offset`: inside the removed span it clamps to its start. */
function afterRemove(position: number, offset: number, length: number): number {
  if (position <= offset) return position;
  return position >= offset + length ? position - length : offset;
}

/**
 * Maps where composed text goes through operations applied while the IME was composing, so the
 * user's text lands where they typed it even when others edited the same block meanwhile.
 * - An insert at or before the range shifts it right; one inside widens it.
 * - A remove shifts it left; a remove that overlaps it clamps it to the removal's start (the
 *   composed text is still inserted there).
 * - A split moves it into the new block if it lies after the split point; a merge moves it into the
 *   block it was merged into.
 * Returns null when the block is removed, or merged without a known join offset: the caller then
 * falls back to the caret.
 */
export function mapCompositionRange(range: CompositionRange, ops: readonly Operation[]): CompositionRange | null {
  let { blockId, from, to } = range;
  for (const op of ops) {
    switch (op.type) {
      case "insert_inline": {
        if (op.blockId !== blockId) break;
        const length = op.inlines.reduce((n, inline) => n + inlineLength(inline), 0);
        if (op.offset <= from) {
          from += length;
          to += length;
        } else if (op.offset < to) {
          to += length;
        }
        break;
      }
      case "remove_inline":
        if (op.blockId !== blockId) break;
        from = afterRemove(from, op.offset, op.length);
        to = afterRemove(to, op.offset, op.length);
        break;
      case "split_block":
        if (op.blockId !== blockId) break;
        if (from >= op.offset && to > op.offset) {
          blockId = op.newBlockId;
          from -= op.offset;
          to -= op.offset;
        } else if (to > op.offset) {
          to = op.offset;
        }
        break;
      case "merge_block":
        if (op.blockId !== blockId) break;
        if (op.joinOffset === undefined) return null;
        blockId = op.intoBlockId;
        from += op.joinOffset;
        to += op.joinOffset;
        break;
      case "remove_block":
        if (op.blockId === blockId) return null;
        break;
      default:
        // Marks, block types and attrs, and moves don't change offsets in the block.
        break;
    }
  }
  return { blockId, from, to };
}
