// Reads what the elements need from a Doc: a block's text and the marks at a point.
import { isTableStructureType, isTextRun, type Block, type BlockId, type Doc, type Mark, type Point, type Selection } from "@molat/engine";

/** Stands for an inline atom in a block's text, as ui-sdk reads tokens. */
export const ATOM_CHARACTER = "￼";

export function findBlock(doc: Doc, id: BlockId): Block | undefined {
  const search = (blocks: readonly Block[]): Block | undefined => {
    for (const block of blocks) {
      if (block.id === id) return block;
      const inner = block.children && search(block.children);
      if (inner) return inner;
    }
    return undefined;
  };
  return search(doc.blocks);
}

/** A text block's content as one string, one character per inline unit. */
export function blockText(block: Block | undefined): string {
  return (block?.content ?? []).map((inline) => (isTextRun(inline) ? inline.text : ATOM_CHARACTER)).join("");
}

/** The mark of `type` on the inline unit just after `point`, or on the last unit when `point` is at the block's end. */
export function markAt(doc: Doc, point: Point, type: string): Mark | undefined {
  const block = findBlock(doc, point.blockId);
  let offset = 0;
  let before: Mark | undefined;
  for (const inline of block?.content ?? []) {
    const length = isTextRun(inline) ? inline.text.length : 1;
    const mark = inline.marks?.find((candidate) => candidate.type === type);
    if (point.offset >= offset && point.offset < offset + length) return mark;
    before = mark;
    offset += length;
  }
  return before;
}

/** A mark and the stretch of its block that carries it without a break. */
export interface MarkedSpan {
  readonly mark: Mark;
  readonly blockId: BlockId;
  readonly from: number;
  readonly to: number;
}

/**
 * The mark of `type` a caret at `point` is in, or right at the end of, with all of
 * the text it covers. Neighbouring text counts when the mark's attrs are the same.
 * With `accepts`, only a mark it accepts counts, after the caret or before it.
 */
export function markAround(doc: Doc, point: Point, type: string, accepts: (mark: Mark) => boolean = () => true): MarkedSpan | undefined {
  const units: { from: number; to: number; mark: Mark | undefined }[] = [];
  let offset = 0;
  for (const inline of findBlock(doc, point.blockId)?.content ?? []) {
    const length = isTextRun(inline) ? inline.text.length : 1;
    units.push({ from: offset, to: offset + length, mark: inline.marks?.find((candidate) => candidate.type === type) });
    offset += length;
  }
  const after = units.findIndex((unit) => unit.from <= point.offset && point.offset < unit.to);
  const before = units.findIndex((unit) => unit.to === point.offset);
  const counts = (index: number) => {
    const mark = units[index]?.mark;
    return mark !== undefined && accepts(mark);
  };
  const hit = counts(after) ? after : counts(before) ? before : -1;
  const mark = units[hit]?.mark;
  if (!mark) return undefined;
  const sameMark = (index: number) => {
    const other = units[index]?.mark;
    return other !== undefined && other.type === mark.type && JSON.stringify(other.attrs ?? {}) === JSON.stringify(mark.attrs ?? {});
  };
  let first = hit;
  let last = hit;
  while (sameMark(first - 1)) first--;
  while (sameMark(last + 1)) last++;
  return { mark, blockId: point.blockId, from: units[first]!.from, to: units[last]!.to };
}

/** Whether the selection covers at least one character. */
export function isRangeSelection(selection: Selection): boolean {
  if (selection.kind !== "text") return false;
  return selection.anchor.blockId !== selection.head.blockId || selection.anchor.offset !== selection.head.offset;
}

/**
 * Whether there is text to format in the selection: a range of text, or several whole blocks with some text in them.
 * One block selected alone (an image) and table cells have menus of their own.
 */
export function hasSelectedText(doc: Doc, selection: Selection): boolean {
  if (selection.kind === "text") return isRangeSelection(selection);
  if (selection.blockIds.length < 2) return false;
  const ids = new Set(selection.blockIds);
  const pending = doc.blocks.map((block) => ({ block, isSelected: false })).reverse();
  while (pending.length > 0) {
    const { block, isSelected: isInSelected } = pending.pop()!;
    const isSelected = isInSelected || ids.has(block.id);
    if (ids.has(block.id) && isTableStructureType(block.type) && block.type !== "table") return false;
    if (isSelected && block.content && block.content.length > 0) return true;
    for (let i = (block.children?.length ?? 0) - 1; i >= 0; i--) pending.push({ block: block.children![i]!, isSelected });
  }
  return false;
}

/** The start of a text selection, in document order when both ends share a block. */
export function selectionStart(selection: Selection): Point | null {
  if (selection.kind !== "text") return null;
  if (selection.anchor.blockId !== selection.head.blockId) return selection.anchor;
  return selection.anchor.offset <= selection.head.offset ? selection.anchor : selection.head;
}
