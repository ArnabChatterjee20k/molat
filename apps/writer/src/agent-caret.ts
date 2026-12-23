// Where the agent's caret is: at the end of what it wrote last. No DOM.
import { contentText } from "@molat/engine";
import type { Block, Operation, Point } from "@molat/engine";

/** The end of the last text in a block, or null when it has none. */
export function endOfBlock(top: Block): Point | null {
  if (top.content) return { blockId: top.id, offset: contentText(top.content).length };
  for (const child of [...(top.children ?? [])].reverse()) {
    const end = endOfBlock(child);
    if (end) return end;
  }
  return null;
}

/** The place after the last text that `ops` put in, or null when they put none in. */
export function caretAfter(ops: readonly Operation[]): Point | null {
  for (const op of [...ops].reverse()) {
    const end = op.type === "insert_inline" ? { blockId: op.blockId, offset: op.offset + contentText(op.inlines).length } : op.type === "insert_block" ? endOfBlock(op.block) : null;
    if (end) return end;
  }
  return null;
}
