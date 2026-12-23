import type { ContentPlace } from "./edit-content.ts";
import type { Block, BlockId, Doc, Inline } from "./model.ts";
import type { BlockPlace } from "./operation.ts";

// Block id → block lookup. Each doc gets its index lazily; applying operations moves the
// index to the new doc and updates only the entries on the changed path, so a keystroke
// never rebuilds it. If an older doc is used again, its index is rebuilt once.

interface IndexEntry {
  readonly block: Block;
  readonly parentId: BlockId | null;
  /** Last known position among siblings; checked before use, so it may be stale. */
  hint: number;
}

type BaseIndex = Map<BlockId, IndexEntry>;

const indexes = new WeakMap<Doc, BaseIndex>();

function addTree(index: Map<BlockId, IndexEntry | null>, blocks: readonly Block[], parentId: BlockId | null): void {
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    index.set(block.id, { block, parentId, hint: i });
    if (block.children) addTree(index, block.children, block.id);
  }
}

function baseIndexOf(doc: Doc): BaseIndex {
  let index = indexes.get(doc);
  if (!index) {
    index = new Map();
    addTree(index as Map<BlockId, IndexEntry | null>, doc.blocks, null);
    indexes.set(doc, index);
  }
  return index;
}

/**
 * A view over a doc's index with pending changes. Operations write to `changes`;
 * `commit` folds them into the base and hands the index to the final doc.
 *
 * A run of operations copies a children or content list once and then edits its own copy in place
 * (content: see edit-content.ts). Whoever reads a block, a list or the doc from the view may keep it,
 * and it must never change under them: so reading one that is still edited in place ends that, and
 * the next operation copies again.
 * `peekBlock` and `peekSiblings` don't, so what they return must be dropped before the next operation;
 * `childIdsOf` doesn't either, and what it returns can be kept.
 */
export interface DocView {
  /** The doc as it is now. It never changes: later operations make a new one. */
  readonly doc: Doc;
  /** The doc as it is now, which later operations may change in place. Only for this file. */
  current: Doc;
  readonly startDoc: Doc;
  readonly base: BaseIndex;
  readonly changes: Map<BlockId, IndexEntry | null>;
  /**
   * Children and content lists made by this run that nobody outside has read: the only ones edited
   * in place. The lists above one of these are in here too.
   */
  readonly unread: Set<readonly Block[] | readonly Inline[]>;
  /** The length and the place of the last edit of content lists this run worked on. Only for edit-content.ts. */
  readonly contentPlaces: Map<readonly Inline[], ContentPlace>;
}

export function viewOf(doc: Doc): DocView {
  return {
    get doc() {
      this.unread.clear();
      return this.current;
    },
    current: doc,
    startDoc: doc,
    base: baseIndexOf(doc),
    changes: new Map(),
    unread: new Set(),
    contentPlaces: new Map(),
  };
}

/** `block`, for a reader who may keep it: its content and children no longer change in place. */
function keepable<T extends Block | undefined>(view: DocView, block: T): T {
  if (block?.content) view.unread.delete(block.content);
  // A list is only ever edited in place while the lists above it are, so all of them stop at once.
  if (block?.children && view.unread.has(block.children)) view.unread.clear();
  return block;
}

/** How many levels of blocks a doc may nest. Ops that would go deeper fail with "too_deep". */
export const MAX_BLOCK_DEPTH = 100;

/** The level of a block: 1 at the top level. 0 for the top level itself (parent null). */
export function depthOf(view: DocView, id: BlockId | null): number {
  let depth = 0;
  for (let current = id; current !== null && depth <= MAX_BLOCK_DEPTH; depth++) current = entryOf(view, current)?.parentId ?? null;
  return depth;
}

/** How many levels a block tree spans: 1 for a block without children. Iterative. */
export function treeHeight(block: Block): number {
  let height = 0;
  const stack: [Block, number][] = [[block, 1]];
  // Stops past MAX_BLOCK_DEPTH, and walks a block reached again (shared references, from
  // in-process callers) only when reached deeper, so the work stays bounded.
  const deepest = new Map<Block, number>();
  while (stack.length > 0) {
    const [current, level] = stack.pop()!;
    if ((deepest.get(current) ?? 0) >= level) continue;
    deepest.set(current, level);
    height = Math.max(height, level);
    if (height > MAX_BLOCK_DEPTH) return height;
    if (Array.isArray(current.children)) for (const child of current.children) if (child !== null && typeof child === "object") stack.push([child, level + 1]);
  }
  return height;
}

export function entryOf(view: DocView, id: BlockId): IndexEntry | undefined {
  const changed = view.changes.get(id);
  if (changed !== undefined) return changed ?? undefined;
  return view.base.get(id);
}

export function blockOf(view: DocView, id: BlockId): Block | undefined {
  return keepable(view, peekBlock(view, id));
}

/** The block, to look at before the next operation only: its content and children may change in place after that. */
export function peekBlock(view: DocView, id: BlockId): Block | undefined {
  return entryOf(view, id)?.block;
}

/** A block apart from its children. */
export type BlockShell = Omit<Block, "children">;

/**
 * The block apart from its children, for a reader that only needs its type, attrs, content or
 * suggestion, and may keep them. Unlike `blockOf`, it leaves the children list open to edits in place.
 */
export function shellOf(view: DocView, id: BlockId): BlockShell | undefined {
  const block = peekBlock(view, id);
  if (block?.content) view.unread.delete(block.content);
  return block;
}

/** The ids of a block's children, in order; undefined when it holds none by nature (a text block, an atom), which is not the same as an empty container. */
export function childIdsOf(view: DocView, id: BlockId): BlockId[] | undefined {
  return peekBlock(view, id)?.children?.map((child) => child.id);
}

export function siblingsOf(view: DocView, parentId: BlockId | null): readonly Block[] {
  const siblings = peekSiblings(view, parentId);
  if (view.unread.has(siblings)) view.unread.clear();
  return siblings;
}

/** The children of a parent (null: the top level), to look at before the next operation only. */
export function peekSiblings(view: DocView, parentId: BlockId | null): readonly Block[] {
  if (parentId === null) return view.current.blocks;
  return peekBlock(view, parentId)?.children ?? [];
}

/**
 * How far the last block looked up in a list was from its hint. Blocks added or removed before it
 * moved it, and its neighbours by about as much, so the next search looks there too.
 */
const drifts = new WeakMap<readonly Block[], number>();

/** How far around a hint to look before searching the whole list. */
const NEARBY = 32;

function indexIn(siblings: readonly Block[], entry: IndexEntry): number {
  const { hint, block } = entry;
  if (siblings[hint] === block) return hint;
  const index = indexNear(siblings, block, hint, hint + (drifts.get(siblings) ?? 0)) ?? siblings.indexOf(block);
  if (index < 0) return index;
  // A block still by its hint says nothing about how far the others moved.
  if (Math.abs(index - hint) > NEARBY) drifts.set(siblings, index - hint);
  entry.hint = index;
  return index;
}

/** Where `block` is, when that is close to one of two places. */
function indexNear(siblings: readonly Block[], block: Block, one: number, other: number): number | undefined {
  for (let distance = 0; distance <= NEARBY; distance++) {
    for (const index of [one - distance, one + distance, other - distance, other + distance]) if (siblings[index] === block) return index;
  }
  return undefined;
}

export function placeOf(view: DocView, id: BlockId): BlockPlace | undefined {
  const entry = entryOf(view, id);
  if (!entry) return undefined;
  return { parentId: entry.parentId, index: indexIn(peekSiblings(view, entry.parentId), entry) };
}

/** Whether `ancestorId` is `id` or one of its ancestors. */
export function isWithin(view: DocView, id: BlockId, ancestorId: BlockId): boolean {
  let current: BlockId | null = id;
  while (current !== null) {
    if (current === ancestorId) return true;
    current = entryOf(view, current)?.parentId ?? null;
  }
  return false;
}

/** The blocks of `ids` that aren't inside another block of `ids`. */
export function outermostOf(view: DocView, ids: readonly BlockId[]): BlockId[] {
  const all = new Set(ids);
  return ids.filter((id) => {
    let current = entryOf(view, id)?.parentId ?? null;
    while (current !== null && !all.has(current)) current = entryOf(view, current)?.parentId ?? null;
    return current === null;
  });
}

/** Puts `block` where the block with the same id is. */
export function replaceBlock(view: DocView, block: Block): void {
  const entry = entryOf(view, block.id)!;
  const siblings = editableChildren(view, entry.parentId);
  const index = indexIn(siblings, entry);
  siblings[index] = block;
  view.changes.set(block.id, { block, parentId: entry.parentId, hint: index });
}

/**
 * The children list of a parent (null: the top level), to edit in place: the run's own copy, made
 * the first time. Does not index new children: use `addToIndex`.
 */
export function editableChildren(view: DocView, parentId: BlockId | null): Block[] {
  const siblings = peekSiblings(view, parentId);
  if (view.unread.has(siblings)) return siblings as Block[];
  const children = siblings.slice();
  drifts.set(children, drifts.get(siblings) ?? 0);
  if (parentId === null) view.current = { ...view.current, blocks: children };
  else replaceBlock(view, { ...peekBlock(view, parentId)!, children });
  view.unread.add(children);
  return children;
}

export function addToIndex(view: DocView, block: Block, parentId: BlockId | null, index: number): void {
  view.changes.set(block.id, { block, parentId, hint: index });
  if (block.children) addTree(view.changes, block.children, block.id);
}

/** Re-points an indexed block at a new parent (for moves). */
export function setParent(view: DocView, id: BlockId, parentId: BlockId | null, index: number): void {
  const entry = entryOf(view, id)!;
  view.changes.set(id, { block: entry.block, parentId, hint: index });
}

/** Removes a block and its descendants from the index; returns their ids. */
export function removeFromIndex(view: DocView, block: Block, removed: Set<BlockId> = new Set()): Set<BlockId> {
  view.changes.set(block.id, null);
  removed.add(block.id);
  // The operation keeps the block as it was removed.
  if (block.content) view.unread.delete(block.content);
  for (const child of block.children ?? []) removeFromIndex(view, child, removed);
  return removed;
}

/** Makes the view's final doc own the updated index. */
export function commitView(view: DocView): void {
  if (view.current === view.startDoc) return;
  if (indexes.get(view.startDoc) !== view.base) return;
  for (const [id, entry] of view.changes) {
    if (entry === null) view.base.delete(id);
    else view.base.set(id, entry);
  }
  indexes.delete(view.startDoc);
  indexes.set(view.current, view.base);
}

// Document-order navigation.

/** The next block in document order (pre-order). With `skipChildren`, steps over the block's descendants. */
export function nextBlock(view: DocView, id: BlockId, skipChildren = false): Block | undefined {
  const block = peekBlock(view, id);
  if (!block) return undefined;
  if (!skipChildren && block.children && block.children.length > 0) return keepable(view, block.children[0]);
  let current: BlockId | null = id;
  while (current !== null) {
    const place: BlockPlace = placeOf(view, current)!;
    const siblings = peekSiblings(view, place.parentId);
    if (place.index + 1 < siblings.length) return keepable(view, siblings[place.index + 1]);
    current = place.parentId;
  }
  return undefined;
}

/** The previous block in document order (pre-order). */
export function previousBlock(view: DocView, id: BlockId): Block | undefined {
  const place = placeOf(view, id);
  if (!place) return undefined;
  if (place.index === 0) return place.parentId === null ? undefined : blockOf(view, place.parentId);
  let block = peekSiblings(view, place.parentId)[place.index - 1]!;
  while (block.children && block.children.length > 0) block = block.children[block.children.length - 1]!;
  return keepable(view, block);
}

export function isTextBlock(block: Block): boolean {
  return block.content !== undefined;
}

/** The first text block at or inside `block`, in document order. */
export function firstTextIn(block: Block): Block | undefined {
  if (block.content) return block;
  for (const child of block.children ?? []) {
    const found = firstTextIn(child);
    if (found) return found;
  }
  return undefined;
}

/** The last text block at or inside `block`, in document order. */
export function lastTextIn(block: Block): Block | undefined {
  if (block.content) return block;
  const children = block.children ?? [];
  for (let i = children.length - 1; i >= 0; i--) {
    const found = lastTextIn(children[i]!);
    if (found) return found;
  }
  return undefined;
}

/** The nearest text block after `id` in document order, not inside it. */
export function nextTextBlock(view: DocView, id: BlockId): Block | undefined {
  return keepable(view, peekNextTextBlock(view, id));
}

/** The next text block, as `nextTextBlock` finds it, to look at before the next operation only. */
export function peekNextTextBlock(view: DocView, id: BlockId): Block | undefined {
  let current: BlockId | null = id;
  while (current !== null) {
    const place: BlockPlace | undefined = placeOf(view, current);
    if (!place) return undefined;
    const siblings = peekSiblings(view, place.parentId);
    for (let i = place.index + 1; i < siblings.length; i++) {
      const text = firstTextIn(siblings[i]!);
      if (text) return text;
    }
    current = place.parentId;
  }
  return undefined;
}

/** The nearest text block before `id` in document order, not an ancestor of it. */
export function previousTextBlock(view: DocView, id: BlockId): Block | undefined {
  let current: BlockId | null = id;
  while (current !== null) {
    const place: BlockPlace | undefined = placeOf(view, current);
    if (!place) return undefined;
    const siblings = peekSiblings(view, place.parentId);
    for (let i = place.index - 1; i >= 0; i--) {
      const text = lastTextIn(siblings[i]!);
      if (text) return keepable(view, text);
    }
    current = place.parentId;
  }
  return undefined;
}

/** Positions from the root down to the block, for comparing document order. */
export function pathOf(view: DocView, id: BlockId): number[] {
  const path: number[] = [];
  let current: BlockId | null = id;
  while (current !== null) {
    const place: BlockPlace | undefined = placeOf(view, current);
    if (!place) return path;
    path.unshift(place.index);
    current = place.parentId;
  }
  return path;
}

/** Negative when block a comes before block b in document order, 0 when equal. */
export function compareBlocks(view: DocView, a: BlockId, b: BlockId): number {
  if (a === b) return 0;
  const pa = pathOf(view, a);
  const pb = pathOf(view, b);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return pa.length - pb.length;
}

// Public lookups on a plain Doc.

/** The block with this id, or undefined. O(1) after the doc's index is built. */
export function findBlock(doc: Doc, id: BlockId): Block | undefined {
  return baseIndexOf(doc).get(id)?.block;
}

/** Where a block sits: its parent id (null = top level) and index. */
export function findPlace(doc: Doc, id: BlockId): BlockPlace | undefined {
  return placeOf(viewOf(doc), id);
}

/** Every text block in document order. */
export function* textBlocks(doc: Doc): Generator<Block> {
  function* walk(blocks: readonly Block[]): Generator<Block> {
    for (const block of blocks) {
      if (block.content) yield block;
      if (block.children) yield* walk(block.children);
    }
  }
  yield* walk(doc.blocks);
}
