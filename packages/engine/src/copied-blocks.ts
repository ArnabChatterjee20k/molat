// The blocks a copy of a selection holds, to be put in this document or another one with `insertContent { isCopied: true }`.
import { contentBetween } from "./content-between.ts";
import { Abort } from "./command-draft.ts";
import type { Schema } from "./create-schema.ts";
import { blockOf, outermostOf, viewOf } from "./doc-index.ts";
import { holdsOnlyFormerPlaces, withoutFormerPlaces } from "./former-place.ts";
import { contentLength, withMarks } from "./inline.ts";
import { readSlice } from "./insert-content.ts";
import type { Block, BlockId, Doc, Inline, Selection } from "./model.ts";
import { isReviewMark } from "./review.ts";
import { checkSelection, orderedRange } from "./selection.ts";
import { outermostUnknownBlock } from "./unknown.ts";

/**
 * The selected blocks as they are, with everything on them the schema doesn't know, but without comments and
 * suggestions, which belong to this document, and without the blocks `leftOut` (ones the selection reaches but holds
 * nothing of; with nothing but empty lines between two of those, both are there as empty default blocks, which stand for the break). Part of the text of one block is a default block, as it is only text. A list item selected from start to
 * end stays one, with the lists in it, but a task's text alone is only text.
 * Null when nothing is selected, or what is selected can't stand on its own: cells or rows without their table, or part
 * of a block of unknown type. Null too for more than `insertContent` takes.
 */
export function copiedBlocks(doc: Doc, selection: Selection, schema: Schema, leftOut: readonly BlockId[] = []): readonly Block[] | null {
  if (!checkSelection(doc, selection).ok) return null;
  const view = viewOf(doc);
  let blocks: readonly Block[] | null;
  if (selection.kind === "blocks") {
    blocks = outermostOf(view, selection.blockIds).map((id) => blockOf(view, id)!);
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
