// The blocks a copy of a selection holds, to be put in this document or another one with `insertContent { isCopied: true }`.
import { contentBetween } from "./content-between.ts";
import type { Schema } from "./create-schema.ts";
import { blockOf, outermostOf, viewOf } from "./doc-index.ts";
import { holdsOnlyFormerPlaces, withoutFormerPlaces } from "./former-place.ts";
import { contentLength, withMarks } from "./inline.ts";
import type { Block, Doc, Inline, Point, Selection } from "./model.ts";
import { isReviewMark } from "./review.ts";
import { checkSelection, orderedRange } from "./selection.ts";
import { outermostUnknownBlock } from "./unknown.ts";

/**
 * The selected blocks as they are, with everything on them the schema doesn't know, but without comments and
 * suggestions, which belong to this document. Part of the text of one block is a default block, as it is only text.
 * Null when nothing is selected, or what is selected can't stand on its own: cells or rows without their table, or part
 * of a block of unknown type.
 */
export function copiedBlocks(doc: Doc, selection: Selection, schema: Schema): readonly Block[] | null {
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
    blocks = contentBetween(doc.blocks, from, to, schema);
    const only = blocks?.length === 1 ? blocks[0]! : undefined;
    if (only?.content && !isWhole(blockOf(view, only.id)!, from, to)) blocks = [{ id: only.id, type: schema.defaultBlock, content: only.content }];
  }
  if (!blocks || blocks.every(holdsOnlyFormerPlaces)) return null;
  return withoutFormerPlaces({ blocks }).blocks.map(withoutReview);
}

function isWhole(block: Block, from: Point, to: Point): boolean {
  return from.offset === 0 && to.offset === contentLength(block.content!);
}

function withoutReview({ suggestion: _, ...block }: Block): Block {
  if (block.content) return { ...block, content: block.content.map(withoutReviewMarks) };
  return block.children ? { ...block, children: block.children.map(withoutReview) } : block;
}

function withoutReviewMarks(inline: Inline): Inline {
  return inline.marks?.some((mark) => isReviewMark(mark.type)) ? withMarks(inline, inline.marks.filter((mark) => !isReviewMark(mark.type))) : inline;
}
