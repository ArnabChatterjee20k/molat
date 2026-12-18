// A three-way merge of documents at block granularity, by block id. Pure data in, data out: no file system, no git.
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
  readonly blocks: ReadonlyMap<BlockId, { readonly block: Block; readonly key: string }>;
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

/** The block as text with its keys in sorted order, so two blocks with the same content have the same key. */
function keyOf(block: Block): string {
  return JSON.stringify(block, (_name, value: unknown) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
    const sorted: Record<string, unknown> = Object.create(null);
    for (const name of Object.keys(value).sort()) sorted[name] = (value as Record<string, unknown>)[name];
    return sorted;
  });
}

function sideOf(doc: Doc): Side | null {
  const ids = idsInTree(doc.blocks);
  if (ids === null) return null;
  const blocks = new Map<BlockId, { readonly block: Block; readonly key: string }>();
  for (const block of doc.blocks) blocks.set(block.id, { block, key: keyOf(block) });
  return { order: doc.blocks.map((block) => block.id), blocks, ids };
}

function sameSequence(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * Merges `ours` and `theirs`, two edits of `base`, block by block (the top-level blocks, by id; a list or table is
 * one block). A block changed on one side only, added or deleted on one side only, takes that side. A block both sides
 * changed the same way is that change. A block both sides changed differently, or one changed and one deleted, is
 * reported in `conflicts` and both texts stay (see `BlockConflictKind`), in an order that depends only on the three documents.
 * Returns null when the documents can't be merged safely: an id repeats, the tree is too deep or too big, the sides
 * moved the same blocks differently, or a block can't be compared.
 * Work is linear in the size of the three documents.
 */
export function mergeByBlock(base: Doc, ours: Doc, theirs: Doc): BlockMerge | null {
  let sides: [Side | null, Side | null, Side | null];
  try {
    sides = [sideOf(base), sideOf(ours), sideOf(theirs)];
  } catch {
    // A block that JSON can't write (a cycle, a nesting too deep for the stack).
    return null;
  }
  const [baseSide, oursSide, theirsSide] = sides;
  if (baseSide === null || oursSide === null || theirsSide === null) return null;

  const taken = new Set<BlockId>([...baseSide.ids, ...oursSide.ids, ...theirsSide.ids]);
  const nextCopyNumber = new Map<string, number>();
  const unusedId = (id: BlockId): BlockId => {
    const stem = `${id.slice(0, 50)}-m`;
    for (let number = nextCopyNumber.get(stem) ?? 1; ; number++) {
      const candidate = `${stem}${number}`;
      if (!taken.has(candidate)) {
        taken.add(candidate);
        nextCopyNumber.set(stem, number + 1);
        return candidate;
      }
    }
  };
  // The tree's depth is capped by `idsInTree`, so this recursion is too.
  const withNewIds = (block: Block): Block => ({ ...block, id: unusedId(block.id), ...(block.children ? { children: block.children.map(withNewIds) } : {}) });

  const kept = new Map<BlockId, Block>();
  const copies = new Map<BlockId, Block>();
  const conflicts: BlockConflict[] = [];
  const seen = new Set<BlockId>();
  for (const id of [...baseSide.order, ...oursSide.order, ...theirsSide.order]) {
    if (seen.has(id)) continue;
    seen.add(id);
    const inBase = baseSide.blocks.get(id);
    const our = oursSide.blocks.get(id);
    const their = theirsSide.blocks.get(id);
    if (inBase !== undefined && our !== undefined && their !== undefined) {
      if (our.key === inBase.key) kept.set(id, their.block);
      else if (their.key === inBase.key || their.key === our.key) kept.set(id, our.block);
      else {
        kept.set(id, their.block);
        const copy = withNewIds(our.block);
        copies.set(id, copy);
        conflicts.push({ blockId: id, kind: "edited-on-both-sides", ourCopyId: copy.id });
      }
    } else if (inBase !== undefined) {
      // Deleted on one side (or both): it goes unless the other side changed it.
      const remaining = our ?? their;
      if (remaining !== undefined && remaining.key !== inBase.key) {
        kept.set(id, remaining.block);
        conflicts.push({ blockId: id, kind: "edited-and-deleted", keptSide: our === undefined ? "theirs" : "ours" });
      }
    } else if (our !== undefined && their !== undefined) {
      if (our.key === their.key) kept.set(id, their.block);
      else {
        kept.set(id, their.block);
        const copy = withNewIds(our.block);
        copies.set(id, copy);
        conflicts.push({ blockId: id, kind: "edited-on-both-sides", ourCopyId: copy.id });
      }
    } else {
      kept.set(id, (our ?? their)!.block);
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
