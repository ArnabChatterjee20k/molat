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

/** Sibling order: by order key, then by block id when two keys collide. */
export function comesBefore(a: { order: string; id: BlockId }, b: { order: string; id: BlockId }): boolean {
  return a.order < b.order || (a.order === b.order && a.id < b.id);
}

function smallest(ids: readonly BlockId[]): BlockId {
  let min = ids[0]!;
  for (const id of ids) if (id < min) min = id;
  return min;
}
