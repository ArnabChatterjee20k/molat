import type * as Y from "yjs";
import type { Block, BlockId, Doc, SchemaSpec } from "@molat/engine";
import { blocksOf, markEncodingFor, readOrder, readParent, readShallowBlock } from "./layout.ts";
import { comesBefore, placementOf, type StoredPosition } from "./placement.ts";

/**
 * The Molat Doc a Y.Doc holds. Reads everything; use it to load, not on every update.
 * Pass the same schema as to `bindYDoc`: it decides how marks are stored and which one shows
 * when two marks that exclude each other were added concurrently.
 */
export function readDoc(ydoc: Y.Doc, schema?: SchemaSpec): Doc {
  const entries = blocksOf(ydoc);
  const encoding = markEncodingFor(schema);
  const positions = new Map<BlockId, StoredPosition>();
  for (const [id, entry] of entries) positions.set(id, { parent: readParent(entry), order: readOrder(entry) });

  const childrenOf = new Map<BlockId | null, { id: BlockId; order: string }[]>();
  for (const [id, position] of positions) {
    const placement = placementOf(id, (other) => positions.get(other));
    if (!placement.isShown) continue;
    const siblings = childrenOf.get(placement.parent) ?? [];
    siblings.push({ id, order: position.order });
    childrenOf.set(placement.parent, siblings);
  }

  const build = (parent: BlockId | null): Block[] => {
    const siblings = childrenOf.get(parent) ?? [];
    siblings.sort((a, b) => (comesBefore(a, b) ? -1 : comesBefore(b, a) ? 1 : 0));
    return siblings.map(({ id }) => {
      const block = readShallowBlock(id, entries.get(id)!, encoding);
      return block.children !== undefined ? { ...block, children: build(id) } : block;
    });
  };
  return { blocks: build(null) };
}
