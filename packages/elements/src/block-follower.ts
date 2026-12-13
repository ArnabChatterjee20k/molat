import type { BlockId, Doc, EditorController } from "@molat/engine";
import { findBlock } from "./doc-reading.ts";

/** A block followed through later edits. */
export interface BlockFollower {
  /** The block while it exists; after it is removed, the nearest block that is left (before it first); null when the document is empty. */
  readonly blockId: BlockId | null;
  /** Stops following. */
  stop(): void;
}

/** Follows `blockId` through every change `controller` applies until `stop` is called. */
export function followBlock(controller: EditorController, blockId: BlockId | null): BlockFollower {
  let current = blockId;
  let before = controller.doc;
  const unsubscribe = controller.subscribe((change) => {
    const after = controller.doc;
    if (change.docChanged && current !== null && !findBlock(after, current)) current = nearestSurvivor(before, after, current);
    before = after;
  });
  return {
    get blockId() {
      return current;
    },
    stop: unsubscribe,
  };
}

/** The block closest to `removedId` in reading order in `before` that `after` still has, looking back first. */
function nearestSurvivor(before: Doc, after: Doc, removedId: BlockId): BlockId | null {
  const order = idsInOrder(before);
  const left = new Set(idsInOrder(after));
  const at = order.indexOf(removedId);
  if (at === -1) return null;
  for (let i = at - 1; i >= 0; i--) if (left.has(order[i]!)) return order[i]!;
  for (let i = at + 1; i < order.length; i++) if (left.has(order[i]!)) return order[i]!;
  return null;
}

function idsInOrder(doc: Doc): BlockId[] {
  const ids: BlockId[] = [];
  const stack = [...doc.blocks].reverse();
  while (stack.length) {
    const block = stack.pop()!;
    ids.push(block.id);
    if (block.children) for (let i = block.children.length - 1; i >= 0; i--) stack.push(block.children[i]!);
  }
  return ids;
}
