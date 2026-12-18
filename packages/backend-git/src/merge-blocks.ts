// A three-way merge of documents at block granularity, by block id, inside containers too. Pure data in, data out: no file system, no git.
import { MAX_BLOCK_DEPTH, type Block, type BlockId, type Doc } from "@molat/engine";

/** The most blocks, nested ones included, a document may have to be merged. */
export const maxMergeBlocks = 100_000;

/** What went wrong with one block that both sides touched. */
export type BlockConflictKind =
  /** Both sides changed the block, differently. Theirs stays in place and our version follows it as a copy with a new id. */
  | "edited-on-both-sides"
  /** One side changed the block and the other deleted it. The changed block stays. */
  | "edited-and-deleted";

export interface BlockConflict {
  readonly blockId: BlockId;
  readonly kind: BlockConflictKind;
  /** For "edited-on-both-sides": the id of our copy of the block (the block `blockId` is theirs). */
  readonly ourCopyId?: BlockId;
  /** For "edited-and-deleted": whose changed block stays. */
  readonly keptSide?: "ours" | "theirs";
}

export interface BlockMerge {
  readonly doc: Doc;
  /** Empty when the two sides touched different blocks. A conflict never drops a side's text. */
  readonly conflicts: readonly BlockConflict[];
}

interface Side {
  /** Top-level block ids in order. */
  readonly order: readonly BlockId[];
  readonly blocks: ReadonlyMap<BlockId, Block>;
  /** Every id in the tree, nested blocks included. */
  readonly ids: ReadonlySet<BlockId>;
}

/** Every id in the tree, or null when one repeats, the tree is deeper than `MAX_BLOCK_DEPTH` or it has too many blocks. */
function idsInTree(blocks: readonly Block[], into: Set<BlockId> = new Set()): Set<BlockId> | null {
  const stack: { readonly block: Block; readonly depth: number }[] = blocks.map((block) => ({ block, depth: 1 }));
  while (stack.length > 0) {
    const { block, depth } = stack.pop()!;
    if (depth > MAX_BLOCK_DEPTH || typeof block.id !== "string" || into.has(block.id) || into.size >= maxMergeBlocks) return null;
    into.add(block.id);
    for (const child of block.children ?? []) stack.push({ block: child, depth: depth + 1 });
  }
  return into;
}

/** The value as text with its keys in sorted order, so two values with the same content have the same key. */
function keyOf(value: unknown): string {
  return JSON.stringify(value, (_name, part: unknown) => {
    if (typeof part !== "object" || part === null || Array.isArray(part)) return part;
    const names = Object.keys(part);
    // Most objects (text runs, marks) already list their keys in order: they are written as they are.
    if (isSorted(names)) return part;
    const sorted: Record<string, unknown> = Object.create(null);
    for (const name of names.sort()) sorted[name] = (part as Record<string, unknown>)[name];
    return sorted;
  });
}

function isSorted(names: readonly string[]): boolean {
  for (let i = 1; i < names.length; i++) if (names[i - 1]! > names[i]!) return false;
  return true;
}

/**
 * Content numbers for blocks: two blocks get the same number exactly when they are equal, key order aside, and two
 * blocks get the same shell number when they are equal apart from their children. A block's number is built from its
 * shell and its children's numbers, so numbering a tree is linear in its size however deep it is.
 */
function blockNumbering() {
  const numbersByKey = new Map<string, number>();
  const numbers = new Map<Block, number>();
  const shellNumbers = new Map<Block, number>();
  const numberFor = (key: string): number => {
    let number = numbersByKey.get(key);
    if (number === undefined) {
      number = numbersByKey.size;
      numbersByKey.set(key, number);
    }
    return number;
  };
  // Recursion depth is capped: `idsInTree` checked every tree first.
  const number = (block: Block): number => {
    const known = numbers.get(block);
    if (known !== undefined) return known;
    const { children, ...shell } = block;
    const shellNumber = numberFor(`s${keyOf(shell)}`);
    const blockNumber = numberFor(children === undefined ? `b${shellNumber}` : `b${shellNumber}:${children.map(number).join(",")}`);
    shellNumbers.set(block, shellNumber);
    numbers.set(block, blockNumber);
    return blockNumber;
  };
  const shellNumber = (block: Block): number => {
    number(block);
    return shellNumbers.get(block)!;
  };
  return { number, shellNumber };
}

type BlockNumbering = ReturnType<typeof blockNumbering>;

function sideOf(doc: Doc): Side | null {
  const ids = idsInTree(doc.blocks);
  if (ids === null) return null;
  const blocks = new Map<BlockId, Block>();
  for (const block of doc.blocks) blocks.set(block.id, block);
  return { order: doc.blocks.map((block) => block.id), blocks, ids };
}

function sameSequence(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * The merge of a container block both sides changed differently, made inside it: its children are merged by id, and
 * so on down. Null when that can't be done cleanly, so the whole block is a conflict: a side isn't a container, both
 * sides changed the block's own fields (type, attrs) differently, both sides changed which children it has or their
 * order (one side may add, delete or move children; with both, a list or a table could come out wrong), or a child
 * is changed differently on both sides or changed on one and deleted on the other.
 */
function mergeInside(base: Block, ours: Block, theirs: Block, numbering: BlockNumbering): Block | null {
  if (base.children === undefined || ours.children === undefined || theirs.children === undefined) return null;
  const { shellNumber } = numbering;
  let shell: Block;
  if (shellNumber(ours) === shellNumber(base)) shell = theirs;
  else if (shellNumber(theirs) === shellNumber(base) || shellNumber(theirs) === shellNumber(ours)) shell = ours;
  else return null;
  const children = mergeChildren(base.children, ours.children, theirs.children, numbering);
  return children === null ? null : { ...shell, children };
}

/** The children of a container merged by id, with no conflict left; null when that can't be done (see `mergeInside`). */
function mergeChildren(base: readonly Block[], ours: readonly Block[], theirs: readonly Block[], numbering: BlockNumbering): Block[] | null {
  const idsOf = (blocks: readonly Block[]): BlockId[] => blocks.map((block) => block.id);
  const baseIds = idsOf(base);
  const oursChanged = !sameSequence(idsOf(ours), baseIds);
  const theirsChanged = !sameSequence(idsOf(theirs), baseIds);
  if (oursChanged && theirsChanged && !sameSequence(idsOf(ours), idsOf(theirs))) return null;
  // The side that changed which children there are decides them; the other side only changed what is in them.
  const [spine, other] = theirsChanged && !oursChanged ? ([theirs, ours] as const) : ([ours, theirs] as const);
  const byId = (blocks: readonly Block[]): Map<BlockId, Block> => new Map(blocks.map((block) => [block.id, block]));
  const baseById = byId(base);
  const otherById = byId(other);
  const spineIds = new Set(idsOf(spine));
  const { number } = numbering;
  // A child the spine deleted must be unchanged on the other side, or its edit would be lost.
  for (const child of base) {
    if (spineIds.has(child.id)) continue;
    const kept = otherById.get(child.id);
    if (kept !== undefined && number(kept) !== number(child)) return null;
  }
  const merged: Block[] = [];
  for (const child of spine) {
    const inBase = baseById.get(child.id);
    const inOther = otherById.get(child.id);
    if (inOther === undefined || number(inOther) === number(child)) merged.push(child);
    else if (inBase === undefined) return null;
    else if (number(child) === number(inBase)) merged.push(inOther);
    else if (number(inOther) === number(inBase)) merged.push(child);
    else {
      const inside = spine === ours ? mergeInside(inBase, child, inOther, numbering) : mergeInside(inBase, inOther, child, numbering);
      if (inside === null) return null;
      merged.push(inside);
    }
  }
  return merged;
}

/**
 * Merges `ours` and `theirs`, two edits of `base`, block by block, by id. A block changed on one side only, added or
 * deleted on one side only, takes that side. A block both sides changed the same way is that change. A container
 * (list, table, quote) both sides changed is merged inside, child by child, when that is clean: different items or
 * cells changed on each side (see `mergeInside`). Otherwise a block both sides changed differently, or one changed and
 * one deleted, is a top-level block conflict, reported in `conflicts`, and both texts stay (see `BlockConflictKind`),
 * in an order that depends only on the three documents.
 * Returns null when the documents can't be merged safely: an id repeats, the tree is too deep or too big, the sides
 * moved the same blocks differently, or a block can't be compared.
 * Work is linear in the size of the three documents.
 */
export function mergeByBlock(base: Doc, ours: Doc, theirs: Doc): BlockMerge | null {
  let sides: [Side | null, Side | null, Side | null];
  const numbering = blockNumbering();
  try {
    sides = [sideOf(base), sideOf(ours), sideOf(theirs)];
    for (const side of sides) for (const block of side?.blocks.values() ?? []) numbering.number(block);
  } catch {
    // A block that JSON can't write (a cycle, attrs nested too deep for the stack) or that isn't shaped as a block.
    return null;
  }
  const [baseSide, oursSide, theirsSide] = sides;
  if (baseSide === null || oursSide === null || theirsSide === null) return null;
  const { number } = numbering;

  const taken = new Set<BlockId>([...baseSide.ids, ...oursSide.ids, ...theirsSide.ids]);
  const nextCopyNumber = new Map<string, number>();
  const unusedId = (id: BlockId): BlockId => {
    const stem = `${id.slice(0, 50)}-m`;
    for (let copyNumber = nextCopyNumber.get(stem) ?? 1; ; copyNumber++) {
      const candidate = `${stem}${copyNumber}`;
      if (!taken.has(candidate)) {
        taken.add(candidate);
        nextCopyNumber.set(stem, copyNumber + 1);
        return candidate;
      }
    }
  };
  // The tree's depth is capped by `idsInTree`, so this recursion is too.
  const withNewIds = (block: Block): Block => ({ ...block, id: unusedId(block.id), ...(block.children ? { children: block.children.map(withNewIds) } : {}) });

  const kept = new Map<BlockId, Block>();
  const copies = new Map<BlockId, Block>();
  const conflicts: BlockConflict[] = [];
  const keepBoth = (id: BlockId, our: Block, their: Block): void => {
    kept.set(id, their);
    const copy = withNewIds(our);
    copies.set(id, copy);
    conflicts.push({ blockId: id, kind: "edited-on-both-sides", ourCopyId: copy.id });
  };
  const seen = new Set<BlockId>();
  for (const id of [...baseSide.order, ...oursSide.order, ...theirsSide.order]) {
    if (seen.has(id)) continue;
    seen.add(id);
    const inBase = baseSide.blocks.get(id);
    const our = oursSide.blocks.get(id);
    const their = theirsSide.blocks.get(id);
    if (inBase !== undefined && our !== undefined && their !== undefined) {
      if (number(our) === number(inBase)) kept.set(id, their);
      else if (number(their) === number(inBase) || number(their) === number(our)) kept.set(id, our);
      else {
        const inside = mergeInside(inBase, our, their, numbering);
        if (inside !== null) kept.set(id, inside);
        else keepBoth(id, our, their);
      }
    } else if (inBase !== undefined) {
      // Deleted on one side (or both): it goes unless the other side changed it.
      const remaining = our ?? their;
      if (remaining !== undefined && number(remaining) !== number(inBase)) {
        kept.set(id, remaining);
        conflicts.push({ blockId: id, kind: "edited-and-deleted", keptSide: our === undefined ? "theirs" : "ours" });
      }
    } else if (our !== undefined && their !== undefined) {
      if (number(our) === number(their)) kept.set(id, their);
      else keepBoth(id, our, their);
    } else {
      kept.set(id, (our ?? their)!);
    }
  }

  // The order of the blocks all three documents have. A side that changed it decides; two different changes can't be merged.
  const inAll = (id: BlockId): boolean => baseSide.blocks.has(id) && oursSide.blocks.has(id) && theirsSide.blocks.has(id);
  const baseOrder = baseSide.order.filter(inAll);
  const oursMoved = !sameSequence(oursSide.order.filter(inAll), baseOrder);
  const theirsMoved = !sameSequence(theirsSide.order.filter(inAll), baseOrder);
  if (oursMoved && theirsMoved && !sameSequence(oursSide.order.filter(inAll), theirsSide.order.filter(inAll))) return null;
  const [spine, other] = theirsMoved && !oursMoved ? ([theirsSide, oursSide] as const) : ([oursSide, theirsSide] as const);

  // The spine's surviving blocks keep its order; the other side's new blocks go after the block they followed there.
  const onSpine = new Set(spine.order.filter((id) => kept.has(id)));
  const gaps = new Map<BlockId | "", BlockId[]>();
  let anchor: BlockId | "" = "";
  for (const id of other.order) {
    if (onSpine.has(id)) anchor = id;
    else if (kept.has(id)) {
      const gap = gaps.get(anchor);
      if (gap) gap.push(id);
      else gaps.set(anchor, [id]);
    }
  }
  const blocks: Block[] = [];
  const place = (id: BlockId): void => {
    blocks.push(kept.get(id)!);
    const copy = copies.get(id);
    if (copy) blocks.push(copy);
  };
  for (const id of gaps.get("") ?? []) place(id);
  for (const id of spine.order) {
    if (!onSpine.has(id)) continue;
    place(id);
    for (const added of gaps.get(id) ?? []) place(added);
  }

  const doc: Doc = { blocks };
  // A block that moved between levels on one side can leave the same id twice.
  if (idsInTree(blocks) === null) return null;
  return { doc, conflicts };
}
