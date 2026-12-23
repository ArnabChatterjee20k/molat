// How deep the writers follow nested blocks.
import { MAX_BLOCK_DEPTH } from "@molat/engine";
import type { Block } from "@molat/engine";

/**
 * Blocks are written nested at most this deep; the writers recurse once per level. The engine refuses deeper documents,
 * but the exporters take any Doc.
 */
const maxNesting = MAX_BLOCK_DEPTH;

/**
 * Blocks that are fixed parts of their parent (rows, cells, items): kept up to two levels past maxNesting, so a table
 * or list at the limit stays whole. Deeper ones (only a malformed document nests them in each other) are flattened too.
 */
const structuralTypes = new Set(["table_row", "table_cell", "table_header", "list_item", "task_item"]);

/**
 * The blocks with every container nested past maxNesting replaced by the blocks without children inside it, in
 * document order, so its text is written as flat paragraphs. The same blocks when nothing is that deep.
 */
export function withNestingCapped(blocks: readonly Block[]): readonly Block[] {
  const stack: [Block, number][] = blocks.map((block): [Block, number] => [block, 1]);
  let isTooDeep = false;
  while (stack.length > 0 && !isTooDeep) {
    const [block, depth] = stack.pop()!;
    if (depth > maxNesting) isTooDeep = true;
    for (const child of block.children ?? []) stack.push([child, depth + 1]);
  }
  return isTooDeep ? cappedBlocks(blocks, 1) : blocks;
}

/** Recurses at most maxNesting levels, plus the two structural levels kept below it. */
function cappedBlocks(blocks: readonly Block[], depth: number): Block[] {
  return blocks.flatMap((block): Block[] => {
    if (!block.children) return [block];
    if (depth < maxNesting || (structuralTypes.has(block.type) && depth < maxNesting + 2)) return [{ ...block, children: cappedBlocks(block.children, depth + 1) }];
    return blocksWithoutChildren(block.children);
  });
}

function blocksWithoutChildren(blocks: readonly Block[]): Block[] {
  const found: Block[] = [];
  const stack: Block[] = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (!block.children) {
      found.push(block);
      continue;
    }
    for (let index = block.children.length - 1; index >= 0; index--) stack.push(block.children[index]!);
  }
  return found;
}
