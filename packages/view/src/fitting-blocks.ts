// What of pasted blocks goes in where some are refused, so one block doesn't cost the others their formatting.
import { isTableStructureType } from "@molat/engine";
import type { Block } from "@molat/engine";

/** Most times the editor is asked whether some of the blocks fit; each time costs about as much as a paste. */
const MAX_TRIES = 64;

/**
 * The blocks with each refused one replaced by what is in it: a container by its children, a text
 * block by a `defaultBlock` with its text, and an atom block by nothing. `fits` says whether the
 * editor takes a list of blocks. After MAX_TRIES, blocks not asked about yet give their text blocks.
 */
export function fittingBlocks(blocks: readonly Block[], fits: (blocks: readonly Block[]) => boolean, defaultBlock: string): Block[] {
  const out: Block[] = [];
  let tries = 0;
  // After a line of text, as a text block on its own would join the caret's line whatever its type.
  const canPlace = (group: readonly Block[]) => ++tries <= MAX_TRIES && fits([{ id: "line-before", type: defaultBlock, content: [] }, ...group]);
  const pending: (readonly Block[])[] = [blocks];
  while (pending.length > 0) {
    const group = pending.pop()!;
    if (group.length === 0) continue;
    if (canPlace(group)) {
      out.push(...group);
      continue;
    }
    if (tries > MAX_TRIES) {
      for (const block of contentsOf(group, true)) if (block.content) out.push(asText(block, defaultBlock));
    } else if (group.length > 1) {
      const middle = group.length >> 1;
      pending.push(group.slice(middle), group.slice(0, middle));
    } else if (group[0]!.children) {
      pending.push(contentsOf(group[0]!.children));
    } else if (group[0]!.content) {
      out.push(asText(group[0]!, defaultBlock));
    }
  }
  return out;
}

function asText(block: Block, defaultBlock: string): Block {
  return { id: block.id, type: defaultBlock, content: block.content ?? [] };
}

/** The blocks with a table's parts (or, when `isDeep`, every container) replaced by what is in them, in order. */
function contentsOf(blocks: readonly Block[], isDeep = false): Block[] {
  const out: Block[] = [];
  const stack = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.children && (isDeep || isTableStructureType(block.type))) for (let i = block.children.length - 1; i >= 0; i--) stack.push(block.children[i]!);
    else if (block.type !== "table_column") out.push(block);
  }
  return out;
}
