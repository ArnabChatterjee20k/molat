// Where a stored block shows up in the Molat Doc. Concurrent edits can leave parent pointers
// that do not form a tree; these rules turn any stored state into one tree, the same on every replica.
import { MAX_BLOCK_DEPTH, type BlockId } from "@molat/engine";

/** A block's stored position: its parent pointer and order key, as written in the Y.Doc. */
export interface StoredPosition {
  readonly parent: BlockId | null;
  readonly order: string;
}

/** Looks up a block's stored position; undefined when the block is not stored. */
export type PositionLookup = (id: BlockId) => StoredPosition | undefined;

/** Where a block sits in the Molat Doc (its parent, and its level: 1 at the top), or that it is not shown. */
export type Placement = { readonly isShown: true; readonly parent: BlockId | null; readonly level: number } | { readonly isShown: false };

/**
 * Rules:
 * - A block whose parent chain reaches a missing block is not shown: a concurrent delete of an
 *   ancestor wins over an insert or move into that subtree.
 * - Parent pointers that form a cycle (two concurrent moves, each into the other) are broken at
 *   the cycle's smallest block id, which is shown at the top level. A cycle longer than
 *   MAX_BLOCK_DEPTH is hidden whole, every member included (see the next rule).
 * - A block whose chain passes more than MAX_BLOCK_DEPTH blocks before it reaches the top level
 *   or a cycle is not shown: the engine allows no deeper nesting, and a peer can store chains of
 *   any length. Its shown blocks then sit at most MAX_BLOCK_DEPTH levels deep, and the walk is
 *   bounded, so placing every block stays linear in the number of blocks.
 * - Otherwise a block is shown under its stored parent.
 */
export function placementOf(id: BlockId, positionOf: PositionLookup): Placement {
  const position = positionOf(id);
  if (position === undefined) return { isShown: false };
  const chain: BlockId[] = [];
  const seenAt = new Map<BlockId, number>();
  let current: BlockId = id;
  for (;;) {
    if (chain.length >= MAX_BLOCK_DEPTH) return { isShown: false };
    const stored = positionOf(current);
    if (stored === undefined) return { isShown: false };
    seenAt.set(current, chain.length);
    chain.push(current);
    if (stored.parent === null) return { isShown: true, parent: position.parent, level: chain.length };
    const loopStart = seenAt.get(stored.parent);
    if (loopStart !== undefined) {
      // The cycle's smallest block is at the top; `id` sits as many levels below it as the chain
      // takes to reach it.
      const root = smallestAt(chain, loopStart);
      return { isShown: true, parent: root === 0 ? null : position.parent, level: root + 1 };
    }
    current = stored.parent;
  }
}

/**
 * Blocks in a parent cycle that `id`'s chain runs into, or an empty list when there is none, or
 * when the chain passes more than MAX_BLOCK_DEPTH blocks first (then nothing it reaches is shown
 * through `id`, see placementOf).
 */
export function cycleAbove(id: BlockId, positionOf: PositionLookup): BlockId[] {
  const chain: BlockId[] = [];
  const seenAt = new Map<BlockId, number>();
  let current: BlockId | null = id;
  while (current !== null && chain.length <= MAX_BLOCK_DEPTH) {
    const stored = positionOf(current);
    if (stored === undefined) return [];
    const loopStart = seenAt.get(current);
    if (loopStart !== undefined) return chain.slice(loopStart);
    seenAt.set(current, chain.length);
    chain.push(current);
    current = stored.parent;
  }
  return [];
}

/**
 * Where a text block's content sits: the shared text it is in and the place of its segment there,
 * or undefined for a block without content. Only compared for siblings with equal order keys.
 */
export type RankLookup = (id: BlockId) => { readonly text: string; readonly ordinal: number } | undefined;

/**
 * Sibling order: by order key. Equal keys (a block split off another takes its key, and two
 * replicas inserting at one place pick the same key) are ordered by where the blocks' text sits
 * in the shared texts, so split-off blocks stay in reading order; blocks with no text there come
 * after, by id.
 */
export function comesBefore(a: { order: string; id: BlockId }, b: { order: string; id: BlockId }, rankOf: RankLookup): boolean {
  if (a.order !== b.order) return a.order < b.order;
  if (a.id === b.id) return false;
  const left = rankOf(a.id);
  const right = rankOf(b.id);
  if (left !== undefined && right !== undefined) return left.text !== right.text ? left.text < right.text : left.ordinal < right.ordinal;
  if (left !== undefined || right !== undefined) return left !== undefined;
  return a.id < b.id;
}

/** Index of the smallest id in `chain` from `start` on. */
function smallestAt(chain: readonly BlockId[], start: number): number {
  let min = start;
  for (let i = start + 1; i < chain.length; i++) if (chain[i]! < chain[min]!) min = i;
  return min;
}
