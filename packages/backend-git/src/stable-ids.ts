// Ids for the blocks of a file that carry none: the same ones each time the file is read.
import { blockHash, type Block, type BlockId, type Doc } from "@molat/engine";

/** What each block goes by, nested ones included: its text, or for a container the text it starts with, so an item added at its end leaves it the same block. */
export function blockNames(blocks: readonly Block[]): Map<Block, string> {
  const names = new Map<Block, string>();
  const nameOf = (block: Block): string => {
    const { id: _id, type, attrs, content, children } = block;
    const first = children?.[0];
    const name = first ? blockHash({ id: "", type, attrs: { first: nameOf(first) } }) : blockHash(content ? { id: "", type, content } : { id: "", type, ...(attrs ? { attrs } : {}) });
    names.set(block, name);
    for (const child of children?.slice(1) ?? []) nameOf(child);
    return name;
  };
  for (const block of blocks) nameOf(block);
  return names;
}

const stableId = (type: string, parent: BlockId, name: string, count: number): BlockId => blockHash({ id: "", type, attrs: { parent, name, count } });

/** The ids `withStableIds` could give the blocks of this document as they are: one written in the file may come from such a block, or from another one that was there before. */
export function stableIdsOf(doc: Doc, names: ReadonlyMap<Block, string>): Set<BlockId> {
  const ids = new Set<BlockId>();
  const walk = (blocks: readonly Block[], parent: BlockId): void => {
    const seen = new Map<string, number>();
    for (const block of blocks) {
      const name = names.get(block)!;
      const count = (seen.get(name) ?? 0) + 1;
      seen.set(name, count);
      ids.add(stableId(block.type, parent, name, count));
      if (block.children) walk(block.children, block.id);
    }
  };
  walk(doc.blocks, "");
  return ids;
}

/**
 * The document with every id in `made` (the ones the reader made up) replaced by one that follows from the block's type,
 * its text and the block it is in. A block typed outside the editor so has one id in every read, also after other blocks
 * of the file changed: a merge, which goes by id, takes it for one block and not for several. Equal blocks in one place
 * are told apart by their order, which a merge must not rely on once they changed (see `editsUnsureBlock`):
 * `unwritten` has the ids given here. Ids the file carries are kept. The reader caps the nesting, so this can recurse.
 */
export function withStableIds(doc: Doc, made: ReadonlySet<BlockId>): { readonly doc: Doc; readonly unwritten: ReadonlySet<BlockId> } {
  if (made.size === 0) return { doc, unwritten: made };
  const taken = new Set<BlockId>();
  const names = blockNames(doc.blocks);
  for (const { id } of names.keys()) if (!made.has(id)) taken.add(id);

  const stable = new Map<BlockId, BlockId>();
  const giveIds = (blocks: readonly Block[], parent: BlockId): Block[] => {
    const seen = new Map<string, number>();
    // All of them before any child: a table's cells name its columns.
    for (const block of blocks) {
      if (!made.has(block.id)) continue;
      const name = names.get(block)!;
      let id: BlockId;
      let count = seen.get(name) ?? 0;
      do id = stableId(block.type, parent, name, ++count);
      while (taken.has(id));
      seen.set(name, count);
      taken.add(id);
      stable.set(block.id, id);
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
  return { doc: { ...doc, blocks: giveIds(doc.blocks, "") }, unwritten: new Set(stable.values()) };
}
