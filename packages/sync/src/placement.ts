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
export type Placement =
  | {
      readonly isShown: true;
      readonly parent: BlockId | null;
      readonly level: number;
      /** The block whose place it shows after: the one it is stored under, when that one can't hold it. */
      readonly after?: BlockId;
    }
  | {
      readonly isShown: false;
      /** The same for a removed container: blocks shown in its place sort by it. */
      readonly after?: BlockId;
    };

/** The containers that were removed but are still stored, for the blocks others put in them meanwhile (#775). */
export interface RemovedContainers {
  has(id: BlockId): boolean;
  /** The blocks stored right under one of them. */
  strays(): Iterable<BlockId>;
  /** Whether a block has text of its own, or is one that shows something by itself, such as an image. */
  hasContent(id: BlockId): boolean;
  /** Whether a block takes another as its child. */
  takes(holder: BlockId, id: BlockId): boolean;
}

/**
 * Rules:
 * - A block whose parent chain reaches a missing block is not shown.
 * - A removed container is not shown. A block stored under one, which its remover can't have seen there, is
 *   shown where the container was: after it (see `SortKey`), in the nearest block around it that takes the block,
 *   else at the top level. If there is no text or other content in the block, or below it, it is not shown.
 * - Parent pointers that form a cycle (two concurrent moves, each into the other) are broken at
 *   the cycle's smallest block id, which is shown at the top level; the other members follow it,
 *   each one level below its stored parent.
 * - A block's level is 1 at the top and one more than its parent's below it. A block deeper than
 *   MAX_BLOCK_DEPTH is not shown: that is the engine's own limit, checked by the same level, so a
 *   block the local editor accepts shows on every replica, and a peer can store chains of any
 *   length without making the shown tree deeper. A block below a cycle member is one level
 *   below that member, however long the cycle is.
 * - A block that has stored children, none of which is shown, is not shown either, and so on up
 *   the chain. The usual cause is a container at MAX_BLOCK_DEPTH whose children all sit past the
 *   limit: the editor's schema refuses a container with no children, so the container goes
 *   with them and every replica (and `readDoc`) agrees on one tree the editor accepts. It shows
 *   again as soon as one of its children does. A container of a type the schema knows with no
 *   stored child left (peers removed its last children at once, such as the cells of a table
 *   row) is not shown either, and it shows again once a child is stored in it. Other blocks with
 *   no stored child (atoms, text blocks, containers of types the schema doesn't know) are not affected, and a cycle's smallest block (shown at the
 *   top level, so not its stored parent's child) does not count as a child of that parent.
 * - A block stored under one that can't hold blocks (a text block, an image) is shown after that
 *   block, at the same level (see `SortKey`). It doesn't count as its child.
 * - Otherwise a block is shown under its stored parent.
 */

/** The ids of the blocks stored with `id` as their parent (any order). */
export type ChildrenLookup = (id: BlockId) => Iterable<BlockId>;

/** Whether a stored block needs a child to be shown (a container the schema knows). */
export type ContainerLookup = (id: BlockId) => boolean;

/** Whether a stored block can hold others. */
export type HolderLookup = (id: BlockId) => boolean;

/** Places many blocks against one unchanging stored state (see the rules above). */
export interface Placer {
  placementOf(id: BlockId): Placement;
  /**
   * The members of the parent cycle that `id`'s chain runs into (`id` among them when it is a
   * member), or undefined when the chain reaches the top or a missing block first. Every block
   * that reaches one cycle gets the same array.
   */
  cycleOf(id: BlockId): readonly BlockId[] | undefined;
}

/**
 * Works each block out once, from its parent's result, so placing n blocks takes O(n) steps
 * however long the chains and cycles are. The stored positions must not change while the placer
 * is in use; make a new one for each batch. Without `storedChildrenOf`, the rule about blocks left
 * without shown children is not applied; without `isContainer`, a block with no stored child is shown;
 * without `canHoldBlocks`, every block can; without `removed`, no container is a removed one.
 */
export function createPlacer(positionOf: PositionLookup, storedChildrenOf?: ChildrenLookup, isContainer?: ContainerLookup, canHoldBlocks: HolderLookup = () => true, removed?: RemovedContainers): Placer {
  interface Resolved {
    readonly level: number;
    readonly isInCycle: boolean;
    readonly cycle: readonly BlockId[] | undefined;
  }
  const known = new Map<BlockId, Resolved>();
  const missing: Resolved = { level: Infinity, isInCycle: false, cycle: undefined };
  const top: Resolved = { level: 0, isInCycle: false, cycle: undefined };
  const isRemoved = (id: BlockId): boolean => removed?.has(id) === true;
  const parentOf = (id: BlockId): BlockId | null => positionOf(id)?.parent ?? null;
  let filled: Set<BlockId> | undefined;
  /** The blocks stored under a removed container with content in them or below them, also below another removed one. */
  const filledStrays = (): ReadonlySet<BlockId> => {
    if (filled !== undefined) return filled;
    filled = new Set();
    for (const stray of removed!.strays()) {
      // Sets: blocks can be stored under each other.
      const below = new Set([stray]);
      let hasContent = false;
      for (const id of below) {
        if ((hasContent = removed!.hasContent(id))) break;
        for (const child of storedChildrenOf?.(id) ?? []) below.add(child);
      }
      for (let id: BlockId | null = hasContent ? stray : null; id !== null && !filled.has(id); id = parentOf(id)) filled.add(id);
    }
    return filled;
  };
  const isBlankStray = (id: BlockId): boolean => removed !== undefined && isRemoved(parentOf(id) ?? "") && !isRemoved(id) && !filledStrays().has(id);
  const resolve = (id: BlockId): Resolved => {
    const found = known.get(id);
    if (found !== undefined) return found;
    // Walk up until a block already worked out, the top level, a missing block or a cycle.
    const chain: BlockId[] = [];
    const seenAt = new Map<BlockId, number>();
    let current: BlockId = id;
    let above: Resolved | undefined;
    for (;;) {
      const done = known.get(current);
      if (done !== undefined) {
        above = done;
        break;
      }
      const stored = positionOf(current);
      if (stored === undefined) {
        above = missing;
        break;
      }
      seenAt.set(current, chain.length);
      chain.push(current);
      if (stored.parent === null) {
        above = top;
        break;
      }
      const loopStart = seenAt.get(stored.parent);
      if (loopStart !== undefined) {
        // chain[loopStart…] is a cycle, each block's parent the next. Its smallest block is at the
        // top, and each member sits one level below its stored parent.
        const cycle = chain.slice(loopStart);
        const root = indexOfSmallest(cycle);
        cycle.forEach((member, j) => known.set(member, { level: ((root - j + cycle.length) % cycle.length) + 1, isInCycle: true, cycle }));
        chain.length = loopStart;
        break;
      }
      current = stored.parent;
    }
    // Below the block reached: each block one level below its parent.
    for (let i = chain.length - 1; i >= 0; i--) {
      const parent = known.get(positionOf(chain[i]!)!.parent!) ?? above!;
      known.set(chain[i]!, { level: isBlankStray(chain[i]!) ? Infinity : parent.level + 1, isInCycle: false, cycle: parent.cycle });
    }
    return known.get(id) ?? missing;
  };
  const isTopOfCycle = (id: BlockId): boolean => {
    const { isInCycle, level } = resolve(id);
    return isInCycle && level === 1;
  };
  /** Up past every block that can't hold others: where a block stored under `from` goes. The chain is at most MAX_BLOCK_DEPTH long. */
  const holderAbove = (from: BlockId | null): BlockId | null => {
    let holder = from;
    while (holder !== null && (isRemoved(holder) || !canHoldBlocks(holder))) holder = isTopOfCycle(holder) ? null : parentOf(holder);
    return holder;
  };
  /** Where a block stored under one that can't hold it goes, and the block it goes after. */
  const landingOf = (id: BlockId): { parent: BlockId | null; after: BlockId } => {
    const stored = parentOf(id)!;
    const landing = { parent: holderAbove(stored), after: stored };
    if (!isRemoved(stored)) return landing;
    let { parent: holder, after } = landing;
    while (holder !== null && !removed!.takes(holder, id)) {
      after = holder;
      holder = isTopOfCycle(holder) ? null : holderAbove(parentOf(holder));
    }
    return { parent: holder, after };
  };
  let landed: Map<BlockId, BlockId[]> | undefined;
  /** The blocks that go to `id` from a removed container. */
  const landedIn = (id: BlockId): readonly BlockId[] => {
    if (landed === undefined) {
      landed = new Map();
      for (const stray of removed?.strays() ?? []) {
        if (isRemoved(stray) || resolve(stray).level > MAX_BLOCK_DEPTH || isTopOfCycle(stray)) continue;
        const { parent } = landingOf(stray);
        if (parent !== null) pushTo(landed, parent, stray);
      }
    }
    return landed.get(id) ?? [];
  };
  // Whether a block with stored children (or a container) has none shown. Recursion only goes down through blocks
  // within MAX_BLOCK_DEPTH, each one level below the last, so it is at most that deep; each block
  // is worked out once and looks at each of its children once.
  const emptied = new Map<BlockId, boolean>();
  const isLeftWithoutShownChildren = (id: BlockId): boolean => {
    if (storedChildrenOf === undefined || !canHoldBlocks(id)) return false;
    const known = emptied.get(id);
    if (known !== undefined) return known;
    let hasChild = false;
    let hasShownChild = false;
    for (const child of storedChildrenOf(id)) {
      if (positionOf(child) === undefined) continue;
      const resolved = resolve(child);
      if (resolved.isInCycle && resolved.level === 1) continue;
      hasChild = true;
      if (resolved.level <= MAX_BLOCK_DEPTH && !isLeftWithoutShownChildren(child)) {
        hasShownChild = true;
        break;
      }
    }
    hasShownChild ||= landedIn(id).some((stray) => !isLeftWithoutShownChildren(stray));
    const result = !hasShownChild && (hasChild || isContainer?.(id) === true);
    emptied.set(id, result);
    return result;
  };
  return {
    placementOf(id) {
      const position = positionOf(id);
      if (position === undefined) return { isShown: false };
      const { level } = resolve(id);
      const isTop = position.parent === null || isTopOfCycle(id);
      if (isRemoved(id)) return isTop || level > MAX_BLOCK_DEPTH || (!isRemoved(position.parent!) && canHoldBlocks(position.parent!)) ? { isShown: false } : { isShown: false, after: position.parent! };
      if (level > MAX_BLOCK_DEPTH || isLeftWithoutShownChildren(id)) return { isShown: false };
      if (isTop) return { isShown: true, parent: null, level };
      if (!isRemoved(position.parent!) && canHoldBlocks(position.parent!)) return { isShown: true, parent: position.parent, level };
      return { isShown: true, ...landingOf(id), level };
    },
    cycleOf: (id) => resolve(id).cycle,
  };
}

function pushTo(lists: Map<BlockId, BlockId[]>, key: BlockId, id: BlockId): void {
  const list = lists.get(key);
  if (list === undefined) lists.set(key, [id]);
  else list.push(id);
}

/**
 * Where a text block's content sits: the shared text it is in and the place of its segment there,
 * or undefined for a block without content. Only compared for siblings with equal order keys.
 */
export type RankLookup = (id: BlockId) => { readonly text: string; readonly ordinal: number } | undefined;

/** A shown text block in a shared text, as `textSortKeys` reads it. */
export interface TextBlockPosition {
  readonly id: BlockId;
  /** The parent it is shown under. */
  readonly parent: BlockId | null;
  readonly order: string;
  /** Split off another block: it sorts by its text, not by its own key. */
  readonly sortsByText: boolean;
}

/**
 * Sort keys of the blocks that sort by their text, given the shown blocks of one shared text in
 * text order. Each takes the key of the nearest block before it in the text, under the same
 * parent, that does not sort by its text; with none, it keeps its own key. Equal keys then order
 * by text (see `comesBefore`), so split-off blocks follow their text even after a concurrent merge
 * joined two blocks' texts. `pin` can hold a block at another key (it returns that key, or
 * undefined to take the derived one); a pinned block counts as having its own key from then on.
 */
export function textSortKeys(blocks: Iterable<TextBlockPosition>, pin?: (id: BlockId, derived: string) => string | undefined): Map<BlockId, string> {
  const keys = new Map<BlockId, string>();
  const lastKey = new Map<BlockId | null, string>();
  for (const block of blocks) {
    if (!block.sortsByText) {
      lastKey.set(block.parent, block.order);
      continue;
    }
    const derived = lastKey.get(block.parent) ?? block.order;
    const pinned = pin?.(block.id, derived);
    keys.set(block.id, pinned ?? derived);
    if (pinned !== undefined) lastKey.set(block.parent, pinned);
  }
  return keys;
}

/**
 * The sort key of a block shown after the one it is stored under (`after`: that block's key), or of a
 * block that others are shown after. All blocks after one point to the same key rather than copy it:
 * keys can be long, and many blocks can follow one.
 */
export interface SharedKey {
  readonly order: string;
  readonly after: SharedKey | undefined;
}

/**
 * What a block sorts by: its order key, or for a block shown after another, that block's key and then
 * its own. So it comes past every sibling with the other's key and before the next one.
 */
export type SortKey = string | SharedKey;

/** The order key among its siblings' that a block sorts by first. */
export function firstKeyOf(key: SortKey): string {
  let part: SortKey = key;
  while (typeof part !== "string" && part.after !== undefined) part = part.after;
  return typeof part === "string" ? part : part.order;
}

export function isSameKey(a: SortKey | undefined, b: SortKey): boolean {
  return a === b || (a !== undefined && compareKeys(a, b) === 0);
}

const compareText = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);

/** The keys from the first block's to this one's. As long as blocks nest, so at most MAX_BLOCK_DEPTH. */
function partsOf(key: SortKey): SharedKey[] {
  const parts: SharedKey[] = [];
  for (let part = typeof key === "string" ? { order: key, after: undefined } : key; ; part = part.after) {
    parts.push(part);
    if (part.after === undefined) return parts.reverse();
  }
}

function compareKeys(a: SortKey, b: SortKey): number {
  if (typeof a === "string" && typeof b === "string") return compareText(a, b);
  const [left, right] = [partsOf(a), partsOf(b)];
  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i++) {
    if (left[i] === right[i]) continue;
    // Others follow these two: many comparisons come back to them.
    const isFollowed = i < left.length - 1 && i < right.length - 1;
    const order = isFollowed ? compareFollowed(left[i]!, right[i]!) : compareText(left[i]!.order, right[i]!.order);
    if (order !== 0) return order;
  }
  return left.length - right.length;
}

/** Results for pairs of long keys, so sorting the blocks after them reads each pair once. */
const compared = new WeakMap<SharedKey, WeakMap<SharedKey, number>>();
const longKey = 100;

function compareFollowed(a: SharedKey, b: SharedKey): number {
  if (a.order.length < longKey || b.order.length < longKey) return compareText(a.order, b.order);
  const known = compared.get(a) ?? new WeakMap<SharedKey, number>();
  const found = known.get(b);
  if (found !== undefined) return found;
  const order = compareText(a.order, b.order);
  compared.set(a, known.set(b, order));
  return order;
}

/**
 * Sibling order: by sort key (the order key, or for a split-off block the key `textSortKeys`
 * gives it). Equal keys (split-off blocks, and two replicas inserting at one place picking the
 * same key) are ordered by where the blocks' text sits in the shared texts, so split-off blocks
 * stay in reading order; blocks with no text there come after, by id.
 */
export function comesBefore(a: { order: SortKey; id: BlockId }, b: { order: SortKey; id: BlockId }, rankOf: RankLookup): boolean {
  const order = compareKeys(a.order, b.order);
  if (order !== 0) return order < 0;
  if (a.id === b.id) return false;
  const left = rankOf(a.id);
  const right = rankOf(b.id);
  if (left !== undefined && right !== undefined) return left.text !== right.text ? left.text < right.text : left.ordinal < right.ordinal;
  if (left !== undefined || right !== undefined) return left !== undefined;
  return a.id < b.id;
}

/** Index of the smallest id in `ids`. */
function indexOfSmallest(ids: readonly BlockId[]): number {
  let min = 0;
  for (let i = 1; i < ids.length; i++) if (ids[i]! < ids[min]!) min = i;
  return min;
}
