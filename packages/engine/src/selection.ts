import type { AppliedOperation } from "./apply-operation.ts";
import { blockOf, compareBlocks, firstTextIn, lastTextIn, viewOf } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import { contentLength } from "./inline.ts";
import type { Block, BlockId, Doc, Point, Selection } from "./model.ts";
import type { Result } from "./operation.ts";
import { fail, ok } from "./result.ts";

export function caret(point: Point): Selection {
  return { kind: "text", anchor: point, head: point };
}

export function pointsEqual(a: Point, b: Point): boolean {
  return a.blockId === b.blockId && a.offset === b.offset;
}

export function selectionsEqual(a: Selection, b: Selection): boolean {
  if (a.kind === "text" && b.kind === "text") return pointsEqual(a.anchor, b.anchor) && pointsEqual(a.head, b.head);
  if (a.kind === "blocks" && b.kind === "blocks") return a.blockIds.length === b.blockIds.length && a.blockIds.every((id, i) => id === b.blockIds[i]);
  return false;
}

export function checkPointIn(view: DocView, point: Point): Result {
  if (typeof point !== "object" || point === null) return fail("invalid_point", "A point is { blockId, offset }.", "Pass a block id and an offset.");
  const block = typeof point.blockId === "string" ? blockOf(view, point.blockId) : undefined;
  if (!block) return fail("invalid_point", `No block with id "${String(point.blockId)}".`, "Use the id of a text block in the current document.", { point });
  if (!block.content) return fail("invalid_point", `Block "${block.id}" is not a text block, so a point cannot be inside it.`, "Point into a text block, or use a blocks selection.", { point });
  const length = contentLength(block.content);
  if (!Number.isInteger(point.offset) || point.offset < 0 || point.offset > length) {
    return fail("invalid_point", `Offset ${String(point.offset)} is outside block "${block.id}" (length ${length}).`, `Use an offset from 0 to ${length}.`, { point, length });
  }
  return ok();
}

/** Whether a point is inside a text block of the doc, at a valid offset. */
export function checkPoint(doc: Doc, point: Point): Result {
  return checkPointIn(viewOf(doc), point);
}

export function checkSelectionIn(view: DocView, selection: Selection): Result {
  if (typeof selection !== "object" || selection === null) return fail("invalid_selection", "A selection is a text range or a list of blocks.", 'Pass { kind: "text", anchor, head } or { kind: "blocks", blockIds }.');
  if (selection.kind === "text") {
    const anchor = checkPointIn(view, selection.anchor);
    if (!anchor.ok) return anchor;
    return checkPointIn(view, selection.head);
  }
  if (selection.kind === "blocks") {
    if (!Array.isArray(selection.blockIds) || selection.blockIds.length === 0) return fail("invalid_selection", "A blocks selection needs at least one block id.", "Pass blockIds.");
    for (const id of selection.blockIds) {
      if (!blockOf(view, id)) return fail("invalid_selection", `No block with id "${String(id)}".`, "Select blocks that exist in the current document.", { blockId: id });
    }
    return ok();
  }
  return fail("invalid_selection", `Unknown selection kind "${String((selection as { kind?: unknown }).kind)}".`, 'Use kind "text" or "blocks".');
}

export function checkSelection(doc: Doc, selection: Selection): Result {
  return checkSelectionIn(viewOf(doc), selection);
}

/** A caret at the start of the first text block, or the first block selected when there is no text. */
export function startSelection(doc: Doc): Selection {
  for (const block of doc.blocks) {
    const text = firstTextIn(block);
    if (text) return caret({ blockId: text.id, offset: 0 });
  }
  return { kind: "blocks", blockIds: doc.blocks.length ? [doc.blocks[0]!.id] : [] };
}

/** Whether a block starts (or ends) with text, not with something a text selection can't reach, such as an image. */
function hasTextAt(end: "first" | "last", block: Block): boolean {
  let edge: Block | undefined = block;
  while (edge && !edge.content) {
    // A table's columns come before its cells and show nothing.
    const shown: Block[] | undefined = edge.children?.filter((child) => child.type !== "table_column");
    edge = shown?.at(end === "first" ? 0 : -1);
  }
  return edge !== undefined;
}

/** Selection over everything in the doc: its text, or all its blocks when it starts or ends with one that has no text. */
export function wholeDocSelection(doc: Doc): Selection {
  const allBlocks: Selection = { kind: "blocks", blockIds: doc.blocks.map((block) => block.id) };
  if (doc.blocks.length === 0 || !hasTextAt("first", doc.blocks[0]!) || !hasTextAt("last", doc.blocks.at(-1)!)) return allBlocks;
  const first = firstTextIn(doc.blocks[0]!)!;
  const last = lastTextIn(doc.blocks.at(-1)!)!;
  return { kind: "text", anchor: { blockId: first.id, offset: 0 }, head: { blockId: last.id, offset: contentLength(last.content!) } };
}

/** Maps a point through one applied operation. `bias` 1 moves a point at an insertion past the inserted content. Null when its block is gone and nothing is left. */
export function mapPoint(point: Point, applied: AppliedOperation, bias: -1 | 1 = 1): Point | null {
  const op = applied.op;
  switch (op.type) {
    case "insert_inline": {
      if (point.blockId !== op.blockId) return point;
      if (point.offset > op.offset || (point.offset === op.offset && bias > 0)) return { blockId: point.blockId, offset: point.offset + contentLength(op.inlines) };
      return point;
    }
    case "remove_inline":
      if (point.blockId !== op.blockId || point.offset <= op.offset) return point;
      return { blockId: point.blockId, offset: Math.max(op.offset, point.offset - op.length) };
    case "split_block":
      if (point.blockId !== op.blockId) return point;
      if (point.offset > op.offset || (point.offset === op.offset && bias > 0)) return { blockId: op.newBlockId, offset: point.offset - op.offset };
      return point;
    case "merge_block":
      if (point.blockId !== op.blockId) return point;
      return { blockId: op.intoBlockId, offset: point.offset + (op.joinOffset ?? 0) };
    case "remove_block":
      if (!applied.removedIds?.has(point.blockId)) return point;
      return applied.relocation ?? null;
    default:
      return point;
  }
}

/** Maps a selection through one applied operation. Null when nothing selected survives. */
export function mapSelection(selection: Selection, applied: AppliedOperation): Selection | null {
  return mapSelectionThrough(selection, [applied]);
}

/**
 * Maps a selection through a run of applied operations, in order. Null when nothing selected survives.
 * Linear in the selection plus the run.
 */
export function mapSelectionThrough(selection: Selection, run: readonly AppliedOperation[]): Selection | null {
  if (run.length === 0) return selection;
  if (selection.kind === "text") return mapRangeThrough(selection, run);
  // Each id with its place in the order: a merge hands the place on to the block merged into.
  const places = new Map<BlockId, number>();
  for (const id of selection.blockIds) if (!places.has(id)) places.set(id, places.size);
  let isReordered = false;
  for (let i = 0; i < run.length; i++) {
    const { op, removedIds, relocation } = run[i]!;
    const merged = op.type === "merge_block" ? places.get(op.blockId) : undefined;
    if (op.type === "merge_block" && merged !== undefined) {
      places.delete(op.blockId);
      places.set(op.intoBlockId, Math.min(merged, places.get(op.intoBlockId) ?? merged));
      isReordered = true;
    }
    if (removedIds) for (const id of removedIds) places.delete(id);
    if (places.size === 0) return relocation ? mapSelectionThrough(caret(relocation), run.slice(i + 1)) : null;
  }
  const blockIds = [...places.keys()];
  if (isReordered) blockIds.sort((a, b) => places.get(a)! - places.get(b)!);
  if (blockIds.length === selection.blockIds.length && blockIds.every((id, i) => id === selection.blockIds[i])) return selection;
  return { kind: "blocks", blockIds };
}

function mapRangeThrough(range: Extract<Selection, { kind: "text" }>, run: readonly AppliedOperation[]): Selection | null {
  let { anchor, head } = range;
  for (const applied of run) {
    const collapsed = pointsEqual(anchor, head);
    const mappedAnchor = mapPoint(anchor, applied, 1);
    const mappedHead = collapsed ? mappedAnchor : mapPoint(head, applied, 1);
    if (!mappedAnchor || !mappedHead) return null;
    anchor = mappedAnchor;
    head = mappedHead;
  }
  return anchor === range.anchor && head === range.head ? range : { kind: "text", anchor, head };
}

/** The start and end of a text selection in document order. */
export function orderedRange(view: DocView, anchor: Point, head: Point): { from: Point; to: Point } {
  const order = compareBlocks(view, anchor.blockId, head.blockId);
  if (order < 0 || (order === 0 && anchor.offset <= head.offset)) return { from: anchor, to: head };
  return { from: head, to: anchor };
}
