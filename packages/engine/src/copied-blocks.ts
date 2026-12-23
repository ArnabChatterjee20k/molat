// The blocks a copy of a selection holds, to be put in this document or another one with `insertContent { isCopied: true }`.
import { contentBetween } from "./content-between.ts";
import { Abort } from "./command-draft.ts";
import type { Schema } from "./create-schema.ts";
import { blockOf, outermostOf, placeOf, viewOf } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import { holdsOnlyFormerPlaces, withoutFormerPlaces } from "./former-place.ts";
import { contentLength, withMarks } from "./inline.ts";
import { readSlice } from "./insert-content.ts";
import type { Block, BlockId, Doc, Inline, Selection } from "./model.ts";
import { isReviewMark } from "./review.ts";
import { checkSelection, orderedRange } from "./selection.ts";
import { isTableCellType, tableGrid } from "./table.ts";
import { outermostUnknownBlock } from "./unknown.ts";

/**
 * The selected blocks as they are, with everything on them the schema doesn't know, but without comments and
 * suggestions, which belong to this document, and without the blocks `leftOut` (ones the selection reaches but holds
 * nothing of; with nothing but empty lines between two of those, both are there as empty default blocks, which stand for the break). Part of the text of one block is a default block, as it is only text. A list item selected from start to
 * end stays one, with the lists in it, but a task's text alone is only text.
 * Cells that fill a rectangle of one table are a table of those cells.
 * Null when nothing is selected, or what is selected can't stand on its own: other cells or rows without their table, or
 * part of a block of unknown type. Null too for more than `insertContent` takes.
 */
export function copiedBlocks(doc: Doc, selection: Selection, schema: Schema, leftOut: readonly BlockId[] = []): readonly Block[] | null {
  if (!checkSelection(doc, selection).ok) return null;
  const view = viewOf(doc);
  let blocks: readonly Block[] | null;
  if (selection.kind === "blocks") {
    const table = tableOfCells(view, selection.blockIds);
    blocks = table ? [table] : outermostOf(view, selection.blockIds).map((id) => blockOf(view, id)!);
    if (blocks.some(({ type }) => schema.blocks.has(type) && !schema.topLevel.has(type))) return null;
  } else {
    const { from, to } = orderedRange(view, selection.anchor, selection.head);
    if (from.blockId === to.blockId && from.offset === to.offset) return null;
    if ([from, to].some(({ blockId }) => outermostUnknownBlock(view, schema, blockId) !== null)) return null;
    blocks = contentBetween(doc.blocks, from, to, schema, (item) => item.children!.length > 1 || schema.blocks.get(item.type)?.attrs?.checked === undefined, new Set(leftOut));
    // Only the break between two blocks, or empty lines: a paste splits the line, whatever those two blocks are.
    if (leftOut.length === 2 && blocks?.every(({ type, content }) => type === schema.defaultBlock && content?.length === 0)) {
      const [before, after] = [from, to].map(({ blockId }): Block => ({ id: blockId, type: schema.defaultBlock, content: [] }));
      blocks = [before!, ...blocks, after!];
    }
    const only = blocks?.length === 1 ? blocks[0]! : undefined;
    if (only?.content && contentLength(only.content) < contentLength(blockOf(view, only.id)!.content!)) blocks = [{ id: only.id, type: schema.defaultBlock, content: only.content }];
  }
  if (!blocks || blocks.every(holdsOnlyFormerPlaces)) return null;
  return canBeInserted(blocks) ? withoutFormerPlaces({ blocks }).blocks.map(withoutReview) : null;
}

/** A table of just these cells, with their columns, or null when they aren't cells of one table that fill a rectangle of it. */
function tableOfCells(view: DocView, ids: readonly BlockId[]): Block | null {
  if (ids.length === 0 || !ids.every((id) => isTableCellType(blockOf(view, id)!.type))) return null;
  const row = placeOf(view, ids[0]!)?.parentId;
  const tableId = row ? placeOf(view, row)?.parentId : null;
  const table = tableId ? blockOf(view, tableId) : undefined;
  const grid = table?.type === "table" ? tableGrid(table) : null;
  if (!table || !grid?.ok) return null;
  const { columns, rows, placeOfCell, isAnchored } = grid.value;
  const selected = new Set(ids);
  let [top, left, bottom, right, area] = [Infinity, Infinity, 0, 0, 0];
  for (const id of selected) {
    const place = placeOfCell(id);
    if (!place) return null;
    top = Math.min(top, place.row);
    left = Math.min(left, place.column);
    bottom = Math.max(bottom, place.row + place.rowspan);
    right = Math.max(right, place.column + place.colspan);
    area += place.rowspan * place.colspan;
  }
  if (area !== (bottom - top) * (right - left)) return null;
  const { suggestion: _, ...shell } = table;
  return {
    ...shell,
    children: [
      ...(isAnchored ? columns.slice(left, right) : []),
      ...rows.slice(top, bottom).map((row) => ({ ...row, children: row.children!.filter((cell) => selected.has(cell.id)) })),
    ],
  };
}

function canBeInserted(blocks: readonly Block[]): boolean {
  try {
    readSlice({ blocks });
    return true;
  } catch (error) {
    if (error instanceof Abort) return false;
    throw error;
  }
}

function withoutReview({ suggestion: _, ...block }: Block): Block {
  if (block.content) return { ...block, content: block.content.map(withoutReviewMarks) };
  return block.children ? { ...block, children: block.children.map(withoutReview) } : block;
}

function withoutReviewMarks(inline: Inline): Inline {
  return inline.marks?.some((mark) => isReviewMark(mark.type)) ? withMarks(inline, inline.marks.filter((mark) => !isReviewMark(mark.type))) : inline;
}
