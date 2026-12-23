// Random operations that are valid for one replica's current Doc, for property tests.
import type { Block, BlockId, Doc, Inline, Mark, Operation } from "@molat/engine";
import type { Replica } from "./replicas.ts";
import { applyOperations } from "./reference-applier.ts";
import { testSchema } from "./schema.ts";

// ---- Random valid operations against one replica's current Doc ------------------------------

export class IdSource {
  private next = 0;
  id(): BlockId {
    return `n${(this.next++).toString(36)}`;
  }
}

/** Small deterministic generator (mulberry32), so one fast-check seed drives many choices. */
export function random(seed: number): (n: number) => number {
  let state = seed >>> 0;
  return (n) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return Math.floor(value * n);
  };
}

interface Located {
  readonly block: Block;
  readonly parentId: BlockId | null;
  readonly index: number;
}

function locate(doc: Doc): Located[] {
  const all: Located[] = [];
  const walk = (blocks: readonly Block[], parentId: BlockId | null): void =>
    blocks.forEach((block, index) => {
      all.push({ block, parentId, index });
      if (block.children) walk(block.children, block.id);
    });
  walk(doc.blocks, null);
  return all;
}

function lengthOf(block: Block): number {
  return (block.content ?? []).reduce((sum, inline) => sum + ("text" in inline && typeof inline.text === "string" ? inline.text.length : 1), 0);
}

function childCount(doc: Doc, parentId: BlockId | null): number {
  if (parentId === null) return doc.blocks.length;
  return locate(doc).find((l) => l.block.id === parentId)!.block.children!.length;
}

function isInside(doc: Doc, id: BlockId, ancestor: BlockId): boolean {
  const found = locate(doc).find((l) => l.block.id === ancestor);
  return found !== undefined && locate({ blocks: found.block.children ?? [] }).some((l) => l.block.id === id);
}

/** Whether `at` is the only child of a container (the top level does not count). */
function isOnlyChild(doc: Doc, at: Located): boolean {
  return at.parentId !== null && childCount(doc, at.parentId) === 1;
}

const words = ["a", "b", "xy", "hello", " ", "zz", "é", "Ω"];
const marks: Mark[] = [
  { type: "bold" },
  { type: "italic" },
  { type: "code" },
  { type: "link", attrs: { href: "https://a" } },
  { type: "link", attrs: { href: "https://b" } },
  { type: "comment", attrs: { id: "c1" } },
  { type: "comment", attrs: { id: "c2" } },
];

/** What a replica could undo: a removed block (re-insert it) or a merge (split it back out). */
type Undo =
  | { readonly kind: "remove"; readonly block: Block; readonly parentId: BlockId | null; readonly index: number }
  | { readonly kind: "merge"; readonly block: Block; readonly intoBlockId: BlockId; readonly joinOffset: number };

const undoHistory = new WeakMap<Replica, Undo[]>();

export function editRandomly(replica: Replica, seed: number, ids: IdSource): void {
  const pick = random(seed);
  const opCount = 1 + pick(3);
  const undos = undoHistory.get(replica) ?? [];
  undoHistory.set(replica, undos);
  // Sometimes one local transaction holds several ops (as an undo batch or a command does),
  // so blocks created and edited in the same transaction are covered.
  const isBatch = pick(3) === 0;
  let doc = replica.doc;
  const batch: Operation[] = [];
  for (let i = 0; i < opCount; i++) {
    const op = randomOperation(doc, pick, ids, undos);
    const undo = undoFor(doc, op);
    if (isBatch) {
      batch.push(op);
      doc = applyOperations(doc, [op], testSchema);
    } else {
      replica.edit([op]);
      doc = replica.doc;
    }
    if (undo) undos.push(undo);
  }
  if (batch.length > 0) replica.edit(batch);
}

function undoFor(doc: Doc, op: Operation): Undo | undefined {
  const all = locate(doc);
  if (op.type === "remove_block") {
    const at = all.find((l) => l.block.id === op.blockId)!;
    return { kind: "remove", block: at.block, parentId: at.parentId, index: at.index };
  }
  if (op.type === "merge_block") {
    const block = all.find((l) => l.block.id === op.blockId)!.block;
    const into = all.find((l) => l.block.id === op.intoBlockId)!.block;
    return { kind: "merge", block, intoBlockId: into.id, joinOffset: lengthOf(into) };
  }
  return undefined;
}

/** Undo of a removal or merge, as the engine's history would send it: the same block ids again. */
function undoOperation(doc: Doc, pick: (n: number) => number, undos: Undo[]): Operation | undefined {
  if (undos.length === 0) return undefined;
  const at = pick(undos.length);
  const undo = undos[at]!;
  const present = new Set(locate(doc).map((l) => l.block.id));
  if (locate({ blocks: [undo.block] }).some((l) => present.has(l.block.id))) return undefined;
  if (undo.kind === "remove") {
    const parent = undo.parentId === null ? undefined : locate(doc).find((l) => l.block.id === undo.parentId)?.block;
    if (undo.parentId !== null && parent?.children === undefined) return undefined;
    undos.splice(at, 1);
    const index = Math.min(undo.index, childCount(doc, undo.parentId));
    return { type: "insert_block", parentId: undo.parentId, index, block: undo.block };
  }
  const into = locate(doc).find((l) => l.block.id === undo.intoBlockId)?.block;
  if (into?.content === undefined || lengthOf(into) < undo.joinOffset) return undefined;
  undos.splice(at, 1);
  return {
    type: "split_block",
    blockId: into.id,
    offset: undo.joinOffset,
    newBlockId: undo.block.id,
    newBlockType: undo.block.type,
    newBlockAttrs: undo.block.attrs ?? {},
  };
}

function randomInlines(pick: (n: number) => number): Inline[] {
  if (pick(5) === 0) return [{ type: "mention", attrs: { id: `u${pick(3)}` } }];
  const mark = pick(2) === 0 ? [marks[pick(marks.length)]!] : [];
  return [{ text: words[pick(words.length)]!, ...(mark.length > 0 ? { marks: mark } : {}) }];
}

function randomBlock(pick: (n: number) => number, ids: IdSource): Block {
  switch (pick(4)) {
    case 0:
      return { id: ids.id(), type: "heading", attrs: { level: 1 + pick(3) }, content: randomInlines(pick) };
    case 1:
      return { id: ids.id(), type: "image", attrs: { src: `img${pick(3)}.png` } };
    case 2:
      return { id: ids.id(), type: "quote", children: [{ id: ids.id(), type: "paragraph", content: randomInlines(pick) }] };
    default:
      return { id: ids.id(), type: "paragraph", content: randomInlines(pick) };
  }
}

export function randomOperation(doc: Doc, pick: (n: number) => number, ids: IdSource, undos: Undo[] = []): Operation {
  const all = locate(doc);
  const texts = all.filter((l) => l.block.content !== undefined);
  const containers = all.filter((l) => l.block.children !== undefined);
  const anyText = texts.length > 0 ? texts[pick(texts.length)]! : undefined;
  const range = (block: Block): [number, number] => {
    const length = lengthOf(block);
    const from = pick(length + 1);
    return [from, from + pick(length - from + 1)];
  };
  const parents: (BlockId | null)[] = [null, ...containers.map((c) => c.block.id)];

  // Undo often: re-inserting removed ids while peers edit around them is where bugs hide.
  if (undos.length > 0 && pick(4) === 0) {
    const undo = undoOperation(doc, pick, undos);
    if (undo) return undo;
  }

  switch (pick(10)) {
    case 0:
      if (anyText) return { type: "insert_inline", blockId: anyText.block.id, offset: pick(lengthOf(anyText.block) + 1), inlines: randomInlines(pick) };
      break;
    case 1:
      if (anyText && lengthOf(anyText.block) > 0) {
        const offset = pick(lengthOf(anyText.block));
        return { type: "remove_inline", blockId: anyText.block.id, offset, length: 1 + pick(lengthOf(anyText.block) - offset) };
      }
      break;
    case 2:
      if (anyText) {
        const [from, to] = range(anyText.block);
        if (to > from) return { type: "add_mark", blockId: anyText.block.id, from, to, mark: marks[pick(marks.length)]! };
      }
      break;
    case 3:
      if (anyText) {
        const [from, to] = range(anyText.block);
        const mark = marks[pick(marks.length)]!;
        if (to > from) {
          return mark.type === "comment" && pick(2) === 0
            ? { type: "remove_mark", blockId: anyText.block.id, from, to, markType: mark.type, attrs: mark.attrs! }
            : { type: "remove_mark", blockId: anyText.block.id, from, to, markType: mark.type };
        }
      }
      break;
    case 4:
      if (all.length > 1) {
        const removing = all[pick(all.length)]!;
        // The engine refuses a change that leaves a container with no children; so does this generator.
        if (!isOnlyChild(doc, removing)) return { type: "remove_block", blockId: removing.block.id };
      }
      break;
    case 5:
      if (all.length > 0) {
        // Half the time move a container, so concurrent moves can form parent cycles.
        const pool = containers.length > 0 && pick(2) === 0 ? containers : all;
        const moving = pool[pick(pool.length)]!.block.id;
        const targets = parents.filter((p) => p !== moving && (p === null || !isInside(doc, p, moving)));
        const parentId = targets[pick(targets.length)]!;
        const from = all.find((l) => l.block.id === moving)!;
        const siblings = childCount(doc, parentId) - (from.parentId === parentId ? 1 : 0);
        const index = pick(siblings + 1);
        // Moving a container's only child elsewhere would leave it empty, which the engine refuses.
        if (from.parentId === parentId || !isOnlyChild(doc, from)) return { type: "move_block", blockId: moving, parentId, index };
      }
      break;
    case 6: {
      const target = all.length > 0 ? all[pick(all.length)]! : undefined;
      if (target?.block.type === "paragraph") return { type: "set_block", blockId: target.block.id, blockType: "heading", attrs: { level: 1 + pick(3) } };
      if (target?.block.type === "heading") {
        return pick(2) === 0
          ? { type: "set_block", blockId: target.block.id, blockType: "paragraph", attrs: {} }
          : { type: "set_block", blockId: target.block.id, attrs: { level: 1 + pick(3) } };
      }
      if (target?.block.type === "image") return { type: "set_block", blockId: target.block.id, attrs: { src: `img${pick(5)}.png` } };
      break;
    }
    case 7:
      if (anyText) {
        const offset = pick(lengthOf(anyText.block) + 1);
        return pick(2) === 0
          ? { type: "split_block", blockId: anyText.block.id, offset, newBlockId: ids.id() }
          : { type: "split_block", blockId: anyText.block.id, offset, newBlockId: ids.id(), newBlockType: "paragraph", newBlockAttrs: {} };
      }
      break;
    case 8:
      if (anyText && anyText.index > 0) {
        const siblings = anyText.parentId === null ? doc.blocks : all.find((l) => l.block.id === anyText.parentId)!.block.children!;
        const before = siblings[anyText.index - 1]!;
        if (before.content !== undefined) return { type: "merge_block", blockId: anyText.block.id, intoBlockId: before.id };
      }
      break;
    case 9: {
      const undo = undoOperation(doc, pick, undos);
      if (undo) return undo;
      break;
    }
  }
  const parentId = parents[pick(parents.length)]!;
  return { type: "insert_block", parentId, index: pick(childCount(doc, parentId) + 1), block: randomBlock(pick, ids) };
}
