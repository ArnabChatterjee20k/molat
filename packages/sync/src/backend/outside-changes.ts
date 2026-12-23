// What a merge brought into a saved document, put into the open editor without what was typed while the save ran being lost.
import { contentLength, createEditor, isTextRun, sliceContent, type Actor, type Block, type BlockId, type Doc, type Editor, type Inline, type Operation } from "@molat/engine";
import { canonicalJson } from "../layout.ts";

/** Who made changes that came with a merge: the store doesn't say. */
const outside: Actor = { kind: "system", id: "sync" };

const isSame = (left: unknown, right: unknown): boolean => left === right || canonicalJson(left) === canonicalJson(right);

/**
 * Makes the editor show `merged`, which a store saved in place of `sent`, with what was typed since `sent` on top. It is
 * a remote change, so undo leaves it alone. Returns the editor's document when it is `merged`, so nothing is left to
 * save, else `merged`. Returns null, and changes nothing, when the two can't be combined for sure, such as when a block
 * was changed in both, or when `merged` is no valid document.
 */
export function showMerged(editor: Editor, sent: Doc, merged: Doc): Doc | null {
  let stored: Doc;
  try {
    stored = createEditor({ doc: merged, schema: editor.schema }).doc;
  } catch {
    return null;
  }
  // On the document that was sent, the changes must give exactly the merged one.
  const trial = createEditor({ doc: sent, schema: editor.schema });
  if (!applyOutside(trial, outsideChanges(sent, stored, sent)) || !isSame(trial.doc, stored)) return null;

  const before = editor.doc;
  let shown: Doc | null = null;
  // Before a listener answers the change with an edit, which isn't saved yet.
  const stop = editor.subscribe(() => void (shown ??= editor.doc));
  try {
    if (!applyOutside(editor, outsideChanges(sent, stored, before))) return null;
  } finally {
    stop();
  }
  // Without a change to make, no listener was called.
  shown ??= before;
  return isSame(shown, stored) ? shown : stored;
}

function applyOutside(editor: Editor, ops: readonly Operation[] | null): boolean {
  return ops !== null && (ops.length === 0 || editor.applyRemote({ ops, actor: outside, addToHistory: false }).ok);
}

/** The document's blocks by id, and what each contains. The key null is the document itself. */
class Tree {
  readonly blocks = new Map<BlockId, Block>();
  readonly parents = new Map<BlockId, BlockId | null>();
  readonly #children = new Map<BlockId | null, readonly Block[]>();

  constructor(doc: Doc) {
    this.#children.set(null, doc.blocks);
    const stack = [...doc.blocks];
    for (const { id } of doc.blocks) this.parents.set(id, null);
    for (let block = stack.pop(); block; block = stack.pop()) {
      this.blocks.set(block.id, block);
      const children = block.children ?? [];
      this.#children.set(block.id, children);
      for (const child of children) {
        this.parents.set(child.id, block.id);
        stack.push(child);
      }
    }
  }

  childrenOf(id: BlockId | null): readonly Block[] {
    return this.#children.get(id) ?? [];
  }
}

/** The changes from `sent` to `merged`, as operations on `shown`: `sent` with later edits. Null when an edit is in their way. */
export function outsideChanges(sent: Doc, merged: Doc, shown: Doc): Operation[] | null {
  const shownTree = new Tree(shown);
  const deletedHere = new Set([...new Tree(sent).blocks.keys()].filter((id) => !shownTree.blocks.has(id)));
  // Removals go first: a block that moved is taken out of one place and put in another under the same id.
  const removals: Operation[] = [];
  const others: Operation[] = [];
  const pairs: { readonly id: BlockId | null; readonly before: readonly Block[]; readonly after: readonly Block[] }[] = [{ id: null, before: sent.blocks, after: merged.blocks }];

  for (let pair = pairs.pop(); pair; pair = pairs.pop()) {
    const { id: parentId, before, after } = pair;
    const old = new Map(before.map((block) => [block.id, block]));
    const staying = after.filter((block) => old.has(block.id) && canBecome(old.get(block.id)!, block));
    const stayingIds = new Set(staying.map(({ id }) => id));

    for (const block of before) {
      if (stayingIds.has(block.id)) continue;
      const now = shownTree.blocks.get(block.id);
      if (now && (!isSame(now, block) || shownTree.parents.get(block.id) !== parentId)) return null;
      // Deleted here too, unless parts of it were moved elsewhere.
      if (!now && hasAnyIn(block, shownTree.blocks)) return null;
      if (now) removals.push({ type: "remove_block", blockId: block.id });
    }

    const place = placing(parentId, shownTree.childrenOf(parentId).map(({ id }) => id).filter((id) => stayingIds.has(id) || !old.has(id)), others);
    const isReordered = !isSameOrder(before.filter(({ id }) => stayingIds.has(id)), staying);
    if (isReordered) {
      const hereNow = shownTree.childrenOf(parentId).filter(({ id }) => stayingIds.has(id));
      if (!isSameOrder(before.filter(({ id }) => stayingIds.has(id)), hereNow)) return null;
    }
    let previous: BlockId | null = null;
    for (const block of after) {
      if (!stayingIds.has(block.id)) {
        // Moved there, deleted here.
        if (deletedHere.size > 0 && hasAnyIn(block, deletedHere)) return null;
        place.insert(block, previous);
        previous = block.id;
        continue;
      }
      const was = old.get(block.id)!;
      const now = shownTree.blocks.get(block.id);
      if (!now) {
        // Deleted here: fine when nothing changed in it.
        if (!isSame(was, block)) return null;
        continue;
      }
      if (isReordered) place.move(block.id, previous);
      if (place.has(block.id)) previous = block.id;
      if (isSame(was, block)) continue;
      if (!isSame(ownPart(was), ownPart(block)) && !isSame(ownPart(now), ownPart(block))) {
        if (!isSame(ownPart(was), ownPart(now))) return null;
        others.push(...changesInBlock(was, block));
      }
      if (block.children) pairs.push({ id: block.id, before: was.children ?? [], after: block.children });
    }
  }
  return [...removals, ...others];
}

/** Puts blocks after others among the children of one block, writing the operations into `ops`. */
function placing(parentId: BlockId | null, order: BlockId[], ops: Operation[]) {
  const present = new Set(order);
  // Blocks are mostly placed from front to back, so the search goes on where the last one ended.
  let lastIndex = 0;
  function indexAfter(previous: BlockId | null): number {
    if (previous === null) return 0;
    if (order[lastIndex] !== previous) {
      const next = order.indexOf(previous, lastIndex);
      lastIndex = next === -1 ? order.indexOf(previous) : next;
    }
    return lastIndex + 1;
  }
  return {
    has: (id: BlockId): boolean => present.has(id),
    insert(block: Block, previous: BlockId | null): void {
      const index = indexAfter(previous);
      order.splice(index, 0, block.id);
      present.add(block.id);
      ops.push({ type: "insert_block", parentId, index, block });
    },
    move(id: BlockId, previous: BlockId | null): void {
      if (!present.has(id) || order[indexAfter(previous)] === id) return;
      order.splice(order.indexOf(id), 1);
      const index = indexAfter(previous);
      order.splice(index, 0, id);
      ops.push({ type: "move_block", blockId: id, parentId, index });
    },
  };
}

/** Whether operations inside the block can make it the other one; else it is taken out and put in anew. */
function canBecome(from: Block, to: Block): boolean {
  return from.type === to.type && !from.content === !to.content && !from.children === !to.children && isSame(from.extra ?? null, to.extra ?? null);
}

/** The block without what is nested in it. */
function ownPart({ children: _, ...own }: Block): Omit<Block, "children"> {
  return own;
}

function hasAnyIn(block: Block, ids: { has(id: BlockId): boolean }): boolean {
  const stack = [block];
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (ids.has(next.id)) return true;
    for (const child of next.children ?? []) stack.push(child);
  }
  return false;
}

const isSameOrder = (left: readonly Block[], right: readonly Block[]): boolean => left.length === right.length && left.every(({ id }, index) => id === right[index]!.id);

function changesInBlock(from: Block, to: Block): Operation[] {
  const ops: Operation[] = [];
  if (!isSame([from.attrs ?? {}, from.suggestion ?? null], [to.attrs ?? {}, to.suggestion ?? null])) {
    ops.push({ type: "set_block", blockId: to.id, attrs: to.attrs ?? {}, suggestion: to.suggestion ?? null });
  }
  if (from.content && to.content) ops.push(...changesInText(to.id, from.content, to.content));
  return ops;
}

/** One replacement: the part between what is the same at the start and at the end. */
function changesInText(blockId: BlockId, from: readonly Inline[], to: readonly Inline[]): Operation[] {
  const looks = new Map<string, number>();
  const before = piecesOf(from, looks);
  const after = piecesOf(to, looks);
  const most = Math.min(before.length, after.length);
  let start = 0;
  let offset = 0;
  while (start < most && before[start]!.key === after[start]!.key) offset += before[start++]!.length;
  let end = 0;
  let endLength = 0;
  while (end < most - start && before[before.length - 1 - end]!.key === after[after.length - 1 - end]!.key) endLength += before[before.length - 1 - end++]!.length;
  const added = sliceContent(to, offset, contentLength(to) - endLength);
  const length = contentLength(from) - endLength - offset;
  return [
    ...(length > 0 ? [{ type: "remove_inline", blockId, offset, length } as const] : []),
    ...(added.length > 0 ? [{ type: "insert_inline", blockId, offset, inlines: added } as const] : []),
  ];
}

/** Characters and atoms, each with a key that says what it is and how it looks. */
function piecesOf(content: readonly Inline[], looks: Map<string, number>): { readonly key: string; readonly length: number }[] {
  return content.flatMap((inline) => {
    const isText = isTextRun(inline);
    const look = canonicalJson(isText ? { ...inline, text: "" } : inline);
    if (!looks.has(look)) looks.set(look, looks.size);
    const number = looks.get(look)!;
    return isText ? Array.from(inline.text, (character) => ({ key: `${number} ${character}`, length: character.length })) : [{ key: `${number}`, length: 1 }];
  });
}
