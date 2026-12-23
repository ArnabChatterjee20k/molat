// What of pasted blocks goes in where some are refused, so one block doesn't cost the others their formatting.
import { isTableStructureType, MAX_INSERT_DEPTH } from "@molat/engine";
import type { Block } from "@molat/engine";

/**
 * Most times the editor is asked whether some of the blocks fit; each time costs about as much as a
 * paste of them. It is asked once per type, and for a type with refused blocks once or twice per
 * different make-up, so only a paste made of dozens of odd combinations gets here.
 */
const MAX_TRIES = 64;
/** Most blocks, counting nested ones, all those times together may be about: a large paste is asked about less often. */
const MAX_BLOCKS_TRIED = 320_000;

/**
 * The blocks with each refused one replaced by what is in it: a container by its children, a text
 * block by a `defaultBlock` with its text, and an atom block by nothing. `fits` says whether the
 * editor takes a list of blocks. Past MAX_TRIES or MAX_BLOCKS_TRIED, blocks not asked about yet give their text blocks.
 */
export function fittingBlocks(blocks: readonly Block[], fits: (blocks: readonly Block[]) => boolean, defaultBlock: string): Block[] {
  let tries = 0;
  let blocksTried = 0;
  const isSpent = (): boolean => tries > MAX_TRIES || blocksTried > MAX_BLOCKS_TRIED;
  const fitting = new Set<Block>();
  const canPlace = (group: readonly Block[]): boolean => {
    tries++;
    for (const block of group) blocksTried += sizes.get(block)!;
    if (isSpent()) return false;
    // A text block on its own would join the caret's line whatever its type, so it is asked about after a line.
    const isFit = fits(group.length === 1 ? [{ id: "line-before", type: defaultBlock, content: [] }, ...group] : group);
    if (isFit) for (const block of group) fitting.add(block);
    return isFit;
  };
  const makeUps = new Map<Block, string>();
  const sizes = new Map<Block, number>();
  for (const block of blocks) readMakeUp(block, makeUps, sizes);

  let current: readonly Block[] = blocks;
  while (true) {
    const unknown = current.filter((block) => !fitting.has(block));
    if (unknown.length === 0) return [...current];
    for (const ofType of groupBy(unknown, (block) => block.type)) {
      if (canPlace(ofType)) continue;
      for (const alike of groupBy(ofType, (block) => makeUps.get(block)!)) {
        // Blocks made up alike get one answer; when they don't, for a reason in one of them, it is looked for by halves.
        if (canPlace(alike) || alike.length === 1 || !canPlace([alike[0]!])) continue;
        const pending: (readonly Block[])[] = [alike.slice(1)];
        while (pending.length > 0) {
          const group = pending.pop()!;
          if (canPlace(group) || group.length === 1 || isSpent()) continue;
          const middle = group.length >> 1;
          pending.push(group.slice(middle), group.slice(0, middle));
        }
      }
    }
    const isOutOfTries = isSpent();
    current = current.flatMap((block): Block[] => {
      if (fitting.has(block)) return [block];
      const inside = isOutOfTries ? contentsOf([block], true) : block.children ? insideOf(block.children, block) : [block];
      return inside.flatMap((part): Block[] => {
        if (!isOutOfTries && block.children) return [part];
        if (!part.content) return [];
        const text: Block = { id: part.id, type: defaultBlock, content: part.content };
        fitting.add(text);
        return [text];
      });
    });
  }
}

/** A refused block's children. A table's rows and cells can't go anywhere without it, so they give what is in them. */
function insideOf(children: readonly Block[], refused: Block): readonly Block[] {
  return isTableStructureType(refused.type) ? contentsOf(children) : children;
}

/** The blocks in groups of one key each, in the order the keys come. */
function groupBy(blocks: readonly Block[], keyOf: (block: Block) => string): Block[][] {
  const groups = new Map<string, Block[]>();
  for (const block of blocks) {
    const group = groups.get(keyOf(block));
    if (group) group.push(block);
    else groups.set(keyOf(block), [block]);
  }
  return [...groups.values()];
}

/**
 * Notes for a block and all in it how many blocks it is, which types it is made of, and whether it is
 * nested too deep to insert: blocks that agree on these are refused or taken alike. Without recursion, children first.
 */
function readMakeUp(root: Block, makeUps: Map<Block, string>, sizes: Map<Block, number>): void {
  const order: Block[] = [root];
  for (let i = 0; i < order.length; i++) order.push(...(order[i]!.children ?? []));
  const read = new Map<Block, { types: ReadonlySet<string>; depth: number }>();
  for (let i = order.length - 1; i >= 0; i--) {
    const block = order[i]!;
    const types = new Set([block.children?.length === 0 ? `empty ${block.type}` : block.type]);
    let depth = 1;
    let size = 1;
    for (const child of block.children ?? []) {
      const inside = read.get(child)!;
      for (const type of inside.types) types.add(type);
      depth = Math.max(depth, inside.depth + 1);
      size += sizes.get(child)!;
    }
    sizes.set(block, size);
    read.set(block, { types, depth });
    makeUps.set(block, `${depth > MAX_INSERT_DEPTH ? "deep " : ""}${block.type}: ${[...types].sort().join(", ")}`);
  }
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
