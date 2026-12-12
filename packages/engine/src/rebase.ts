import type { AppliedOperation } from "./apply-operation.ts";
import type { BlockId, Point } from "./model.ts";
import type { BlockPlace, Operation } from "./operation.ts";
import { mapPoint } from "./selection.ts";

// Moves an operation recorded earlier (an undo step) past an operation applied since, so it
// still targets the same content. Returns [] when its target is gone. Filled-in fields are
// dropped: applying the result fills them in again from the current document.

function isGone(id: BlockId, over: AppliedOperation): boolean {
  return over.removedIds?.has(id) === true;
}

function mapText(point: Point, over: AppliedOperation, bias: -1 | 1): Point | null {
  if (over.op.type === "remove_block" && isGone(point.blockId, over)) return null;
  return mapPoint(point, over, bias);
}

function removal(place: BlockPlace, parentId: BlockId | null, index: number): number {
  return place.parentId === parentId && place.index < index ? index - 1 : index;
}

function insertion(place: BlockPlace, parentId: BlockId | null, index: number, bias: -1 | 1): number {
  return place.parentId === parentId && (place.index < index || (place.index === index && bias > 0)) ? index + 1 : index;
}

function mapPlace(place: BlockPlace, over: AppliedOperation, bias: -1 | 1): BlockPlace | null {
  const { parentId } = place;
  if (parentId !== null && isGone(parentId, over)) return null;
  let index = place.index;
  const op = over.op;
  switch (op.type) {
    case "insert_block":
      index = insertion(op, parentId, index, bias);
      break;
    case "remove_block":
      if (op.removed) index = removal(op.removed, parentId, index);
      break;
    case "merge_block":
      if (op.removed) index = removal(op.removed, parentId, index);
      break;
    case "move_block":
      if (op.from) index = removal(op.from, parentId, index);
      index = insertion(op, parentId, index, bias);
      break;
    case "split_block":
      if (over.insertedAt) index = insertion(over.insertedAt, parentId, index, bias);
      break;
    default:
      return place;
  }
  return index === place.index ? place : { parentId, index };
}

/** Maps a range [from, to) of one block; may split into two ranges (an insertion or a split landed inside). */
function mapRange(blockId: BlockId, from: number, to: number, over: AppliedOperation): { blockId: BlockId; from: number; to: number }[] {
  const op = over.op;
  if (op.type === "insert_inline" && op.blockId === blockId && op.offset > from && op.offset < to) {
    let length = 0;
    for (const inline of op.inlines) length += "text" in inline && typeof inline.text === "string" ? inline.text.length : 1;
    return [
      { blockId, from: op.offset + length, to: to + length },
      { blockId, from, to: op.offset },
    ];
  }
  const start = mapText({ blockId, offset: from }, over, 1);
  const end = mapText({ blockId, offset: to }, over, -1);
  if (!start || !end) return [];
  if (start.blockId === end.blockId) return end.offset > start.offset || from === to ? [{ blockId: start.blockId, from: start.offset, to: Math.max(start.offset, end.offset) }] : [];
  if (op.type === "split_block") {
    const out = [];
    if (end.offset > 0) out.push({ blockId: end.blockId, from: 0, to: end.offset });
    if (op.offset > start.offset) out.push({ blockId: start.blockId, from: start.offset, to: op.offset });
    return out;
  }
  return [];
}

export function rebaseOperation(op: Operation, over: AppliedOperation): Operation[] {
  switch (op.type) {
    case "insert_inline": {
      const point = mapText({ blockId: op.blockId, offset: op.offset }, over, -1);
      return point ? [{ type: "insert_inline", blockId: point.blockId, offset: point.offset, inlines: op.inlines }] : [];
    }
    case "remove_inline":
      return mapRange(op.blockId, op.offset, op.offset + op.length, over)
        .filter((range) => range.to > range.from)
        .map((range) => ({ type: "remove_inline", blockId: range.blockId, offset: range.from, length: range.to - range.from }));
    case "add_mark":
      return mapRange(op.blockId, op.from, op.to, over).map((range) => ({ type: "add_mark", blockId: range.blockId, from: range.from, to: range.to, mark: op.mark }));
    case "remove_mark":
      return mapRange(op.blockId, op.from, op.to, over).map((range) => ({
        type: "remove_mark",
        blockId: range.blockId,
        from: range.from,
        to: range.to,
        markType: op.markType,
        ...(op.attrs !== undefined ? { attrs: op.attrs } : {}),
      }));
    case "insert_block": {
      const place = mapPlace(op, over, 1);
      return place ? [{ type: "insert_block", parentId: place.parentId, index: place.index, block: op.block }] : [];
    }
    case "remove_block":
      return isGone(op.blockId, over) ? [] : [{ type: "remove_block", blockId: op.blockId }];
    case "move_block": {
      if (isGone(op.blockId, over)) return [];
      const place = mapPlace(op, over, 1);
      return place ? [{ type: "move_block", blockId: op.blockId, parentId: place.parentId, index: place.index }] : [];
    }
    case "set_block":
      if (isGone(op.blockId, over)) return [];
      return [{ type: "set_block", blockId: op.blockId, ...(op.blockType !== undefined ? { blockType: op.blockType } : {}), ...(op.attrs !== undefined ? { attrs: op.attrs } : {}) }];
    case "split_block": {
      const point = mapText({ blockId: op.blockId, offset: op.offset }, over, -1);
      if (!point) return [];
      return [{
        type: "split_block",
        blockId: point.blockId,
        offset: point.offset,
        newBlockId: op.newBlockId,
        ...(op.newBlockType !== undefined ? { newBlockType: op.newBlockType } : {}),
        ...(op.newBlockAttrs !== undefined ? { newBlockAttrs: op.newBlockAttrs } : {}),
      }];
    }
    case "merge_block": {
      if (isGone(op.blockId, over)) return [];
      let into = op.intoBlockId;
      if (isGone(into, over)) {
        if (over.op.type !== "merge_block") return [];
        into = over.op.intoBlockId;
      }
      return [{ type: "merge_block", blockId: op.blockId, intoBlockId: into }];
    }
  }
}

const ROOT = "\u0000root";

/** Blocks (and parents, ROOT for the top level) an operation reads or changes. */
function idsOf(op: Operation, applied?: AppliedOperation): string[] {
  switch (op.type) {
    case "insert_block":
      return [op.parentId ?? ROOT, op.block.id];
    case "remove_block":
      return [op.blockId, ...(op.removed ? [op.removed.parentId ?? ROOT] : [])];
    case "move_block":
      return [op.blockId, op.parentId ?? ROOT, ...(op.from ? [op.from.parentId ?? ROOT] : [])];
    case "split_block":
      return [op.blockId, op.newBlockId, ...(applied?.insertedAt ? [applied.insertedAt.parentId ?? ROOT] : [])];
    case "merge_block":
      return [op.blockId, op.intoBlockId, ...(op.removed ? [op.removed.parentId ?? ROOT] : [])];
    default:
      return [op.blockId];
  }
}

/** Whether `over` can change where `op` applies. Conservative: false only when they share no block or parent. */
function isAffected(op: Operation, over: AppliedOperation, overIds: ReadonlySet<string>): boolean {
  for (const id of idsOf(op)) {
    if (overIds.has(id) || over.removedIds?.has(id)) return true;
  }
  return false;
}

/** Rebases a list of operations past every applied operation, in order. Returns the same array when none changed. */
export function rebaseOperations(ops: readonly Operation[], over: readonly AppliedOperation[]): readonly Operation[] {
  let current = ops;
  for (const applied of over) {
    const overIds = new Set(idsOf(applied.op, applied));
    if (!current.some((op) => isAffected(op, applied, overIds))) continue;
    const next: Operation[] = [];
    for (const op of current) {
      if (isAffected(op, applied, overIds)) next.push(...rebaseOperation(op, applied));
      else next.push(op);
    }
    current = next;
  }
  return current;
}
