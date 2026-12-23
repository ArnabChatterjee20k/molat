import { peekBlock, replaceBlock } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import { contentLength, inlineLength, joinedContent, markSpans, normalizeContent, sliceContent } from "./inline.ts";
import { isTextRun } from "./model.ts";
import type { Block, BlockId, Inline, Mark } from "./model.ts";
import type { MarkSpan } from "./operation.ts";
import { isInsidePair } from "./well-formed.ts";

// How operations edit a text block's content. A run copies a content list once and then edits its own
// copy in place (see DocView), and it remembers the length of the list and the place of the last edit.
// So many edits to one long block, each near the one before, cost about what they change, not the
// length of the block each time.

/** What a run knows about a content list. */
export interface ContentPlace {
  length: number;
  /** An inline near the last edit (or one past the last inline), and the offset it starts at. */
  index: number;
  start: number;
  /** Whether the list is known to be canonical (its text aside: see `joinedContent`). */
  isCanonical: boolean;
}

function placeIn(view: DocView, content: readonly Inline[]): ContentPlace {
  let place = view.contentPlaces.get(content);
  if (!place) view.contentPlaces.set(content, (place = { length: contentLength(content), index: 0, start: 0, isCanonical: false }));
  return place;
}

/** Moves the place to the first inline that ends after `offset`, or past the last inline. */
function moveTo(content: readonly Inline[], place: ContentPlace, offset: number): void {
  // From the start or the end of the content when that is nearer.
  if (offset < Math.abs(place.start - offset)) place.index = place.start = 0;
  if (place.length - offset < Math.abs(place.start - offset)) [place.index, place.start] = [content.length, place.length];
  while (place.start > offset) place.start -= inlineLength(content[--place.index]!);
  while (place.index < content.length && place.start + inlineLength(content[place.index]!) <= offset) place.start += inlineLength(content[place.index++]!);
}

interface Stretch {
  readonly index: number;
  /** The offset the first inline starts at. */
  readonly start: number;
  readonly inlines: readonly Inline[];
}

/** The inlines that [from, to] is in, whole. With `withNeighbours`, also the ones that only touch it. */
function stretchOf(view: DocView, content: readonly Inline[], from: number, to: number, withNeighbours = false): Stretch {
  const place = placeIn(view, content);
  moveTo(content, place, from);
  let { index, start } = place;
  let end = index;
  for (let pos = start; end < content.length && (withNeighbours ? pos <= to : pos < to); end++) pos += inlineLength(content[end]!);
  if (withNeighbours && index > 0 && start === from) start -= inlineLength(content[--index]!);
  return { index, start, inlines: content.slice(index, end) };
}

/** The length of a text block's content. */
export function lengthOf(view: DocView, block: Block): number {
  return placeIn(view, block.content!).length;
}

/** The inlines that [from, to) is in, whole, and the offset the first one starts at. To look at before the next operation only. */
export function inlinesAcross(view: DocView, block: Block, from: number, to: number): { readonly start: number; readonly inlines: readonly Inline[] } {
  return stretchOf(view, block.content!, from, to);
}

/** The inlines covering [from, to), cut at the edges. Not normalized. */
export function contentBetween(view: DocView, block: Block, from: number, to: number): Inline[] {
  const { start, inlines } = stretchOf(view, block.content!, from, to);
  return sliceContent(inlines, from - start, to - start);
}

/** `markSpans` for the block's content. */
export function markSpansBetween(view: DocView, block: Block, from: number, to: number, matches: (mark: Mark) => boolean): MarkSpan[] {
  const { start, inlines } = stretchOf(view, block.content!, from, to);
  return markSpans(inlines, from - start, to - start, matches).map((span) => ({ ...span, from: span.from + start, to: span.to + start }));
}

/**
 * The character `offset` is inside of, between the two halves of its surrogate pair, if any. Text is read
 * only for an offset inside a run: a run many edits joined is one string only once it is read, and
 * cutting it there needs that anyway.
 */
export function characterAround(view: DocView, block: Block, offset: number): string | undefined {
  const { start, inlines } = stretchOf(view, block.content!, offset, offset);
  const [inline] = inlines;
  if (inline === undefined || !isTextRun(inline) || !isInsidePair(inline.text, offset - start)) return undefined;
  return inline.text.slice(offset - start - 1, offset - start + 1);
}

/** The most inlines put in place with one `splice`, which takes them as arguments. */
const MAX_SPLICED = 1000;

/** Puts `inlines` where [from, to) is, keeping the content canonical. */
export function replaceContent(view: DocView, id: BlockId, from: number, to: number, inlines: readonly Inline[]): void {
  const block = peekBlock(view, id)!;
  const content = block.content!;
  const place = placeIn(view, content);
  place.isCanonical ||= joinedContent(content) === content;
  const isPairCut = characterAround(view, block, from) !== undefined || characterAround(view, block, to) !== undefined;
  const normalize = isPairCut ? normalizeContent : joinedContent;
  // Away from the edit, canonical content stays canonical. Other content is normalized as a whole.
  const { index, start, inlines: old } = place.isCanonical ? stretchOf(view, content, from, to, true) : { index: 0, start: 0, inlines: content };
  const changed = normalize([...sliceContent(old, 0, from - start), ...inlines, ...sliceContent(old, to - start, place.length - start)]);
  let next: Inline[];
  if (changed.length > MAX_SPLICED) next = content.slice(0, index).concat(changed, content.slice(index + old.length));
  else {
    next = view.unread.has(content) ? (content as Inline[]) : content.slice();
    next.splice(index, old.length, ...changed);
  }
  if (next !== content) showContent(view, block, next);
  view.contentPlaces.set(next, { length: place.length - (to - from) + contentLength(inlines), index, start, isCanonical: true });
}

/** Cuts the block's content off at `offset`; returns the content from there on, for a block to insert at once. */
export function cutContent(view: DocView, id: BlockId, offset: number): readonly Inline[] {
  const block = peekBlock(view, id)!;
  const content = block.content!;
  const place = placeIn(view, content);
  const isPairCut = characterAround(view, block, offset) !== undefined;
  moveTo(content, place, offset);
  const { length, index, start, isCanonical } = place;
  let head: readonly Inline[] = content.slice(0, index);
  let tail: readonly Inline[] = content.slice(index);
  if (start < offset) {
    const cut = tail.slice(0, 1);
    (head as Inline[]).push(...sliceContent(cut, 0, offset - start));
    (tail as Inline[]).splice(0, 1, ...sliceContent(cut, offset - start, length - start));
  }
  if (!isCanonical || isPairCut) [head, tail] = [normalizeContent(head), normalizeContent(tail)];
  showContent(view, block, head);
  view.unread.add(tail);
  view.contentPlaces.set(head, { length: offset, index: head.length, start: offset, isCanonical: true });
  view.contentPlaces.set(tail, { length: length - offset, index: 0, start: 0, isCanonical: true });
  return tail;
}

/** Puts the content of `from` after the content of block `intoId`. `from` keeps its own list. */
export function joinContent(view: DocView, intoId: BlockId, from: Block): void {
  const into = peekBlock(view, intoId)!;
  const [first, second] = [into.content!, from.content!];
  const [start, added] = [placeIn(view, first), placeIn(view, second)];
  start.isCanonical ||= joinedContent(first) === first;
  added.isCanonical ||= joinedContent(second) === second;
  let next: readonly Inline[] = first.concat(second);
  if (start.isCanonical && added.isCanonical) {
    // Only the two inlines at the seam can join.
    const seam = [...first.slice(-1), ...second.slice(0, 1)];
    (next as Inline[]).splice(Math.max(0, first.length - 1), seam.length, ...joinedContent(seam));
  } else next = joinedContent(next);
  const length = start.length + added.length;
  showContent(view, into, next);
  view.contentPlaces.delete(second);
  view.contentPlaces.set(next, { length, index: next.length, start: length, isCanonical: true });
}

/** Gives the block a content list this run made, which it may edit in place until someone reads it. */
function showContent(view: DocView, block: Block, content: readonly Inline[]): void {
  replaceBlock(view, { ...block, content });
  view.unread.delete(block.content!);
  view.contentPlaces.delete(block.content!);
  view.unread.add(content);
}
