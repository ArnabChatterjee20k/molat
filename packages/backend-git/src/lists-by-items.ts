// Finds a list or a quote again in a file that changed: its id is on its first line, so a line typed above that one
// takes it away. Here a list stands for a quote too, and an item for a block in the quote.
import type { Block, BlockId, SchemaSpec } from "@molat/engine";
import { listTypesOf } from "./merge-blocks.ts";
import type { FileDoc } from "./repeated-blocks.ts";
import { blockNames, withStableIds } from "./stable-ids.ts";

/**
 * `theirs` with the id a list has in `base` on the list that holds its items now. Only when that can't be another list:
 * the id is gone, all items of it that are left are in one list of its type in the same block, which `base` doesn't
 * have, and that list has no item that was, or by its text may have been, anywhere else. The blocks without an id in it get the ones that follow from
 * the list's id, as in every read. Linear in the size of the two documents.
 */
export function withListsByItems(base: FileDoc, theirs: FileDoc, schema: SchemaSpec): FileDoc {
  const listTypes = listTypesOf(schema).add("blockquote");
  const [parentsInBase, parentsInTheirs] = [parentsOf(base.doc.blocks), parentsOf(theirs.doc.blocks)];
  if (!listsOf(base.doc.blocks, listTypes).some(({ id }) => !parentsInTheirs.has(id))) return theirs;
  const isKnown = (id: BlockId): boolean => parentsInTheirs.has(id) && !theirs.unwritten.has(id) && !base.writtenTwice.has(id) && !theirs.writtenTwice.has(id);

  // By the text of an item whose id is no longer in the file: the list it was in, or null for more than one.
  const [baseNames, theirNames] = [blockNames(base.doc.blocks), blockNames(theirs.doc.blocks)];
  const lostFrom = new Map<string, Block | null>();
  for (const [block, name] of baseNames) {
    const parent = parentsInBase.get(block.id);
    if (parent && listTypes.has(parent.type) && !isKnown(block.id)) lostFrom.set(name, (lostFrom.get(name) ?? parent) === parent && lostFrom.get(name) !== null ? parent : null);
  }
  /** Whether an item of a list in `theirs` was in another list than `list`, or may have been. */
  const isFromElsewhere = (item: Block, list: Block): boolean => {
    if (parentsInBase.has(item.id)) return parentsInBase.get(item.id) !== list;
    const from = lostFrom.get(theirNames.get(item)!);
    return from !== undefined && from !== list;
  };

  const newIds = new Map<BlockId, BlockId>();
  const visit = (list: Block, parent: Block | null): void => {
    if (!listTypes.has(list.type) || parentsInTheirs.has(list.id)) return;
    const left = list.children?.filter(({ id }) => parentsInTheirs.has(id)) ?? [];
    const now = left[0] && parentsInTheirs.get(left[0].id);
    if (!now || now.type !== list.type || parentsInBase.has(now.id)) return;
    if (parentsInTheirs.get(now.id)?.id !== parent?.id) return;
    // An item without an id in `base` got one that follows from the list's new id when the file was saved since: it can't be told.
    if (!theirs.unwritten.has(now.id) && list.children!.some(({ id }) => base.unwritten.has(id))) return;
    if (!left.every(({ id }) => isKnown(id) && parentsInTheirs.get(id) === now)) return;
    if (now.children!.some((item) => isFromElsewhere(item, list))) return;
    newIds.set(now.id, list.id);
  };
  const walk = (blocks: readonly Block[], parent: Block | null): void => {
    for (const block of blocks) {
      visit(block, parent);
      if (block.children) walk(block.children, block);
    }
  };
  walk(base.doc.blocks, null);
  if (newIds.size === 0) return theirs;

  const renamed = (blocks: readonly Block[]): Block[] => blocks.map((block) => ({ ...block, id: newIds.get(block.id) ?? block.id, ...(block.children ? { children: renamed(block.children) } : {}) }));
  const unwritten = new Set([...theirs.unwritten].filter((id) => !newIds.has(id)));
  return { ...withStableIds({ ...theirs.doc, blocks: renamed(theirs.doc.blocks) }, unwritten), writtenTwice: theirs.writtenTwice };
}

function listsOf(blocks: readonly Block[], listTypes: ReadonlySet<string>): Block[] {
  return blocks.flatMap((block) => [...(listTypes.has(block.type) ? [block] : []), ...(block.children ? listsOf(block.children, listTypes) : [])]);
}

/** Every block's id with the block it is in, null at the top. */
function parentsOf(blocks: readonly Block[]): Map<BlockId, Block | null> {
  const parents = new Map<BlockId, Block | null>();
  const walk = (children: readonly Block[], parent: Block | null): void => {
    for (const block of children) {
      parents.set(block.id, parent);
      if (block.children) walk(block.children, block);
    }
  };
  walk(blocks, null);
  return parents;
}
