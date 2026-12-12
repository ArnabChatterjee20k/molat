import type * as Y from "yjs";
import type { Block, BlockId, Doc } from "@molat/engine";
import { blocksOf, readOrder, readParent, readShallowBlock } from "./layout.ts";
import { comesBefore, placementOf, type StoredPosition } from "./placement.ts";

/** The Molat Doc a Y.Doc holds. Reads everything; use it to load, not on every update. */
export function readDoc(ydoc: Y.Doc): Doc {
  const entries = blocksOf(ydoc);
  const positions = new Map<BlockId, StoredPosition>();
  for (const [id, entry] of entries) positions.set(id, { parent: readParent(entry), order: readOrder(entry) });

  const childrenOf = new Map<BlockId | null, { id: BlockId; order: string }[]>();
  for (const [id, position] of positions) {
    const placement = placementOf(id, positions);
    if (!placement.isShown) continue;
    const siblings = childrenOf.get(placement.parent) ?? [];
    siblings.push({ id, order: position.order });
    childrenOf.set(placement.parent, siblings);
  }

  const build = (parent: BlockId | null): Block[] => {
    const siblings = childrenOf.get(parent) ?? [];
    siblings.sort((a, b) => (comesBefore(a, b) ? -1 : comesBefore(b, a) ? 1 : 0));
    return siblings.map(({ id }) => {
      const block = readShallowBlock(id, entries.get(id)!);
      return block.children !== undefined ? { ...block, children: build(id) } : block;
    });
  };
  return { blocks: build(null) };
}
