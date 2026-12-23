// Ids for the blocks of a file that carry none: the same ones each time the file is read.
import { blockHash, type Block, type BlockId, type Doc } from "@molat/engine";
import type { NamedDoc } from "./repeated-blocks.ts";

/**
 * The document with every id in `made` (the ones the reader made up) replaced by one that follows from the block's type,
 * its text and the block it is in. A block typed outside the editor so has one id in every read, also after other blocks
 * of the file changed: a merge, which goes by id, takes it for one block and not for several. Equal blocks in one place
 * are told apart by their order, which a merge must not rely on once they changed (see `editsUnsureBlock`): `names` says
 * what each of them goes by. Ids the file carries are kept. The reader caps the nesting, so this can recurse.
 */
export function withStableIds(doc: Doc, made: ReadonlySet<BlockId>): NamedDoc {
  if (made.size === 0) return { doc, names: new Map() };
  const taken = new Set<BlockId>();
  const names = new Map<Block, string>();
  /** What a block goes by: its text, or for a container the text it starts with, so an item added at its end leaves it the same block. */
  const nameOf = (block: Block): string => {
    const { id: _id, type, attrs, content, children } = block;
    const first = children?.[0];
    const name = first ? blockHash({ id: "", type, attrs: { first: nameOf(first) } }) : blockHash(content ? { id: "", type, content } : { id: "", type, ...(attrs ? { attrs } : {}) });
    names.set(block, name);
    for (const child of children?.slice(1) ?? []) nameOf(child);
    if (!made.has(block.id)) taken.add(block.id);
    return name;
  };
  for (const block of doc.blocks) nameOf(block);

  const stable = new Map<BlockId, BlockId>();
  const stableNames = new Map<BlockId, string>();
  const giveIds = (blocks: readonly Block[], parent: BlockId): Block[] => {
    const seen = new Map<string, number>();
    // All of them before any child: a table's cells name its columns.
    for (const block of blocks) {
      if (!made.has(block.id)) continue;
      const name = names.get(block)!;
      let id: BlockId;
      let count = seen.get(name) ?? 0;
      do id = blockHash({ id: "", type: block.type, attrs: { parent, name, count: ++count } });
      while (taken.has(id));
      seen.set(name, count);
      taken.add(id);
      stable.set(block.id, id);
      stableNames.set(id, name);
    }
    return blocks.map((block) => {
      const id = stable.get(block.id) ?? block.id;
      const column = block.attrs !== undefined && Object.hasOwn(block.attrs, "column") ? stable.get(block.attrs.column as BlockId) : undefined;
      return {
        ...block,
        id,
        ...(column === undefined ? {} : { attrs: { ...block.attrs, column } }),
        ...(block.children ? { children: giveIds(block.children, id) } : {}),
      };
    });
  };
  return { doc: { ...doc, blocks: giveIds(doc.blocks, "") }, names: stableNames };
}
