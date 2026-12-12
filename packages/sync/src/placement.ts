// Where a stored block shows up in the Molat Doc. Concurrent edits can leave parent pointers
// that do not form a tree; these rules turn any stored state into one tree, the same on every replica.
import type { BlockId } from "@molat/engine";

/** A block's stored position: its parent pointer and order key, as written in the Y.Doc. */
export interface StoredPosition {
  readonly parent: BlockId | null;
  readonly order: string;
}

/** Looks up a block's stored position; undefined when the block is not stored. */
export type PositionLookup = (id: BlockId) => StoredPosition | undefined;

/** Where a block sits in the Molat Doc, or that it is not shown. */
export type Placement = { readonly isShown: true; readonly parent: BlockId | null } | { readonly isShown: false };

/**
 * Rules:
 * - A block whose parent chain reaches a missing block is not shown: a concurrent delete of an
 *   ancestor wins over an insert or move into that subtree.
 * - Parent pointers that form a cycle (two concurrent moves, each into the other) are broken at
 *   the cycle's smallest block id, which is shown at the top level. Nothing in the cycle is lost.
 * - Otherwise a block is shown under its stored parent.
 */
export function placementOf(id: BlockId, positionOf: PositionLookup): Placement {
  const position = positionOf(id);
  if (position === undefined) return { isShown: false };
  const chain: BlockId[] = [];
  const seenAt = new Map<BlockId, number>();
  let current: BlockId = id;
  for (;;) {
    const stored = positionOf(current);
    if (stored === undefined) return { isShown: false };
    seenAt.set(current, chain.length);
    chain.push(current);
    if (stored.parent === null) return { isShown: true, parent: position.parent };
    const loopStart = seenAt.get(stored.parent);
    if (loopStart !== undefined) {
      const cycle = chain.slice(loopStart);
      return { isShown: true, parent: cycle.includes(id) && smallest(cycle) === id ? null : position.parent };
    }
    current = stored.parent;
  }
}

/** Blocks in a parent cycle that `id`'s chain runs into, or an empty list when there is none. */
export function cycleAbove(id: BlockId, positionOf: PositionLookup): BlockId[] {
  const chain: BlockId[] = [];
  const seenAt = new Map<BlockId, number>();
  let current: BlockId | null = id;
  while (current !== null) {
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

function smallest(ids: readonly BlockId[]): BlockId {
  let min = ids[0]!;
  for (const id of ids) if (id < min) min = id;
  return min;
}
