// Word's tracked changes as suggestions on blocks, for import. Word tracks paragraph marks, so what happened to a block
// shows only from a run of paragraphs: rejecting an inserted mark, or accepting a deleted one, joins two of them.
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK, isTextRun } from "@molat/engine";
import type { Actor, BlockSuggestion, Inline, Mark } from "@molat/engine";
import { normalizeInlines, sameMarks } from "../inline-runs.ts";
import type { MutableBlock } from "../reading.ts";
import type { ReviewReading } from "./import.ts";
import { readWordDate } from "./review.ts";

/** One tracked insertion or deletion. A move away is a deletion and a move here an insertion, both with the move's name. */
export interface Revision {
  readonly isInsertion: boolean;
  readonly suggestion: string;
  readonly author: Actor;
  readonly move?: string;
}

/** A paragraph as the blocks it was read into: more than one when pictures stand in its text. */
export interface TrackedParagraph {
  readonly blocks: readonly MutableBlock[];
  /** Its mark is new: rejecting that joins it to the next paragraph. */
  readonly insertion?: Revision | undefined;
  /** Its mark goes: accepting that joins it to the next paragraph. */
  readonly deletion?: Revision | undefined;
  /** The type it had before a tracked change, and the suggestion to make of that. */
  readonly previous?: { readonly block: NonNullable<BlockSuggestion["previous"]>; readonly suggest: () => Pick<BlockSuggestion, "suggestion" | "author"> };
  /** One of several lines of a code block, so nothing about the block itself. */
  readonly isLineOfCode?: true;
}

/** Paragraphs that follow each other, in the body or in a cell, with null where a table stands. */
export interface ParagraphFlow {
  readonly paragraphs: (TrackedParagraph | null)[];
  readonly isCell: boolean;
  /** Whether the next paragraph joins one that stays when the deletions are accepted. */
  isJoining?: boolean;
}

type Pictures = ReviewReading["pictures"];
type PictureParts = ReviewReading["pictureParts"];

export function addParagraph(flow: ParagraphFlow, paragraph: TrackedParagraph, pictures: Pictures): void {
  const wasJoining = flow.isJoining === true && flow.paragraphs.at(-1) != null;
  flow.paragraphs.push(paragraph);
  flow.isJoining = paragraph.deletion !== undefined && (wasJoining || !isWholly(paragraph, "deletion", pictures));
}

/** Whether nothing but tracked insertions (or deletions) is in a paragraph. True for an empty one. */
function isWholly(paragraph: TrackedParagraph, kind: "insertion" | "deletion", pictures: Pictures): boolean {
  if (paragraph.isLineOfCode || paragraph.blocks.length === 0) return false;
  const type = kind === "insertion" ? INSERTION_MARK : DELETION_MARK;
  return paragraph.blocks.every((block) => (block.content ? block.content.every((inline) => inline.marks?.some((mark) => mark.type === type)) : block.type !== "image" || pictures.get(block)?.[kind] !== undefined));
}

/** Containers that are new, removed or moved when everything in them is. */
const groupTypes = new Set(["blockquote", "callout", "bullet_list", "ordered_list", "task_list", "list_item", "task_item"]);

/**
 * Puts the suggestions on the blocks, and takes the marks that say the same off their text. Blocks change in place. Linear
 * in the document; it recurses as deep as the file's elements nest, which the XML parser caps.
 */
export function readBlockSuggestions(blocks: MutableBlock[], review: ReviewReading): void {
  if (review.suggestions.size === 0 && ![...review.lists.values()].some(Boolean) && !review.flows.some((flow) => flow.paragraphs.some((paragraph) => paragraph?.previous))) return;
  /** Blocks that are new or removed as a whole, moves included. */
  const whole = new Map<MutableBlock, Revision>();
  const empty = new Set<MutableBlock>();
  for (const flow of review.flows) {
    // A block has one suggestion, and new text can say it is new by itself: what joins and what was split comes first.
    const gone = (["insertion", "deletion"] as const).flatMap((kind) => readRuns(flow, kind, review.pictures));
    for (const [block, revision] of gone) {
      if (block.suggestion) continue;
      // What is new and goes again is there neither way: an empty line is left out, and text is a removal of new text.
      if (whole.get(block)?.isInsertion && !revision.isInsertion && block.content?.length === 0) empty.add(block);
      else whole.set(block, revision);
    }
    for (const paragraph of flow.paragraphs) {
      const block = paragraph?.blocks.length === 1 ? paragraph.blocks[0]! : undefined;
      if (!paragraph?.previous || paragraph.isLineOfCode || !block?.content || block.suggestion || whole.has(block)) continue;
      const { block: previous, suggest } = paragraph.previous;
      if (previous.blockType === block.type && (block.type !== "heading" || previous.attrs?.level === block.attrs?.level)) continue;
      block.suggestion = { kind: "set", ...suggest(), previous };
    }
  }
  for (const [picture, { insertion, deletion }] of review.pictures) {
    const revision = deletion ?? insertion;
    if (revision && !whole.has(picture)) whole.set(picture, revision);
  }
  for (const [table, revision] of review.tables) {
    whole.set(table, revision);
    eachBlockIn(table, (block) => {
      // One suggestion can both add the table and take lines out of it.
      const own = block === table ? undefined : whole.get(block);
      if (own?.suggestion === revision.suggestion && own.isInsertion === revision.isInsertion) whole.delete(block);
      // What was split in a new table, or is to be joined in one that goes, comes and goes with it.
      if (block.suggestion?.kind === (revision.isInsertion ? "split" : "join")) delete block.suggestion;
      withoutMark(block, revision);
    });
  }
  for (const [list, previous] of review.lists) {
    if (!previous || list.suggestion) continue;
    const { "w:author": name, "w:date": date } = previous.change.attrs;
    const suggestion = review.createReviewId();
    review.suggestions.set(suggestion, readWordDate(date));
    list.suggestion = { kind: "set", suggestion, author: review.authorOf(name), previous: { blockType: previous.type } };
  }
  if (empty.size > 0) {
    for (const block of empty) whole.delete(block);
    takeOut(blocks, empty);
  }
  for (const block of blocks) groupWhole(block, whole);
  matchMoves(blocks, whole, review.pictureParts);
  for (const [block, revision] of whole) {
    block.suggestion = { kind: revision.isInsertion ? "insert" : "remove", suggestion: revision.suggestion, author: revision.author };
    eachBlockIn(block, (inner) => withoutMark(inner, revision));
  }
  holdArrivals(blocks);
}

/**
 * Reads the runs of paragraphs whose marks are all new (or all go). One paragraph of a run stays when they are resolved:
 * the first with text of its own, else the last. Those with nothing of their own are new (or removed) as a whole; any other
 * was split off (or is to join) the one before it that stays. Suggests the latter, and returns the former.
 */
function readRuns(flow: ParagraphFlow, kind: "insertion" | "deletion", pictures: Pictures): (readonly [MutableBlock, Revision])[] {
  const { paragraphs, isCell } = flow;
  const gone: (readonly [MutableBlock, Revision])[] = [];
  for (let start = 0; start < paragraphs.length; start++) {
    if (!paragraphs[start]?.[kind]) continue;
    let end = start;
    while (paragraphs[end]?.[kind]) end++;
    // The paragraph after the last such mark is part of the run. A cell always keeps one.
    const hasLast = paragraphs[end] != null || (isCell && end === paragraphs.length);
    const run = paragraphs.slice(start, paragraphs[end] ? end + 1 : end) as TrackedParagraph[];
    start = end;
    const isGone = run.map((paragraph) => isWholly(paragraph, kind, pictures));
    let kept = isGone.indexOf(false);
    if (kept === -1 && hasLast) kept = run.length - 1;
    let stays = kept;
    run.forEach((paragraph, index) => {
      if (index === kept) return;
      const revision = paragraph[kind] ?? run[index - 1]![kind]!;
      if (isGone[index]) {
        for (const block of paragraph.blocks) gone.push([block, revision]);
        return;
      }
      link(run[stays]!, paragraph, run[index - 1]![kind]!);
      stays = index;
    });
  }
  return gone;
}

/** Suggests that a paragraph was split off the one before it, or is to join it. */
function link(before: TrackedParagraph, paragraph: TrackedParagraph, { isInsertion, suggestion, author }: Revision): void {
  const target = before.blocks.at(-1);
  const block = paragraph.blocks[0];
  if (before.isLineOfCode || paragraph.isLineOfCode || !target?.content || !block?.content || block.suggestion) return;
  block.suggestion = isInsertion ? { kind: "split", suggestion, author, from: target.id } : { kind: "join", suggestion, author };
}

/**
 * Moves the blocks of text boxes that stand before a paragraph which was split off, or is to join, to after the last such
 * paragraph: rejecting or accepting that joins it to the block before it, which would be the box. Linear in the document.
 */
export function placeBoxesAfterJoined(blocks: MutableBlock[], boxBlocks: { has(block: MutableBlock): boolean }): void {
  const boxesAfter = new Map<MutableBlock, MutableBlock[]>();
  const moved = new Set<MutableBlock>();
  let boxes: MutableBlock[] = [];
  let besideBoxes: readonly MutableBlock[] | undefined;
  let joined: MutableBlock | undefined;
  const settle = (): void => {
    if (joined) {
      boxesAfter.set(joined, boxes);
      for (const box of boxes) moved.add(box);
    }
    boxes = [];
    joined = undefined;
  };
  const visit = (block: MutableBlock, _index: number, siblings: readonly MutableBlock[]): void => {
    const { suggestion } = block;
    if (boxBlocks.has(block)) {
      if (boxes.length === 0) besideBoxes = siblings;
      boxes.push(block);
    }
    // Gone as a whole when what is around it joins.
    else if ((suggestion?.kind === "insert" || suggestion?.kind === "remove") && !suggestion.holdsKept) return;
    else if (groupTypes.has(block.type)) block.children?.forEach(visit);
    // A new list item goes when its split is rejected, and what it held would come out of the list.
    else if (suggestion?.kind === "join" || (suggestion?.kind === "split" && (boxes.length === 0 || siblings === besideBoxes))) {
      if (boxes.length > 0) joined = block;
    } else {
      settle();
      // What is in a table is not joined with what is around it.
      block.children?.forEach(visit);
      settle();
    }
  };
  blocks.forEach(visit);
  settle();
  if (moved.size === 0) return;
  const place = (siblings: MutableBlock[]): void => {
    const placed = siblings.filter((block) => !moved.has(block)).flatMap((block) => [block, ...(boxesAfter.get(block) ?? [])]);
    siblings.length = 0;
    for (const block of placed) {
      siblings.push(block);
      if (block.children && !boxBlocks.has(block)) place(block.children);
    }
  };
  place(blocks);
}

/** Takes blocks out, and the lists, items and quotes that held nothing else. */
function takeOut(blocks: MutableBlock[], taken: ReadonlySet<MutableBlock>): void {
  const kept = blocks.filter((block) => {
    if (taken.has(block)) return false;
    if (!block.children || block.children.length === 0) return true;
    takeOut(block.children, taken);
    return block.children.length > 0;
  });
  blocks.length = 0;
  for (const block of kept) blocks.push(block);
}

/** Moves a change that everything in a container has onto the container. */
function groupWhole(block: MutableBlock, whole: Map<MutableBlock, Revision>): void {
  if (!block.children || block.children.length === 0) return;
  for (const child of block.children) groupWhole(child, whole);
  const first = whole.get(block.children[0]!);
  if (!groupTypes.has(block.type) || !first || block.suggestion) return;
  for (const child of block.children) {
    const other = whole.get(child);
    if (other?.suggestion !== first.suggestion || other.isInsertion !== first.isInsertion || other.move !== first.move) return;
  }
  for (const child of block.children) whole.delete(child);
  whole.set(block, first);
}

/** Makes one suggested move of each named one whose blocks read the same at both places; the others stay removed there and new here. */
function matchMoves(blocks: readonly MutableBlock[], whole: Map<MutableBlock, Revision>, pictureParts: PictureParts): void {
  const moves = new Map<string, { readonly from: MutableBlock[]; readonly to: MutableBlock[] }>();
  const visit = (block: MutableBlock): void => {
    const revision = whole.get(block);
    // Molat moves what is in a list item, not the item.
    if (revision?.move !== undefined && (block.type === "list_item" || block.type === "task_item")) {
      whole.delete(block);
      for (const child of block.children!) whole.set(child, revision);
    } else if (revision?.move !== undefined) {
      let move = moves.get(revision.move);
      if (!move) moves.set(revision.move, (move = { from: [], to: [] }));
      move[revision.isInsertion ? "to" : "from"].push(block);
      return;
    }
    block.children?.forEach(visit);
  };
  blocks.forEach(visit);
  for (const { from, to } of moves.values()) {
    if (from.length === 0 || to.length === 0) continue;
    const { suggestion, author } = whole.get(to[0]!)!;
    // A line put in a new list was moved into it: then only what the lists and quotes hold matches.
    const pairs = pairsOf(from, to, suggestion, pictureParts) ?? pairsOf(from.flatMap(leavesOf), to.flatMap(leavesOf), suggestion, pictureParts);
    if (!pairs) continue;
    for (const block of [...from, ...to]) whole.delete(block);
    for (const [there, here] of pairs) {
      const isRetyped = there.type !== here.type || (there.type === "heading" && there.attrs?.level !== here.attrs?.level);
      const previous = isRetyped ? { previous: { blockType: there.type, ...(there.attrs ? { attrs: there.attrs } : {}) } } : {};
      here.suggestion = { kind: "move", suggestion, author, from: there.id, ...previous };
      eachBlockIn(here, (block) => withoutMark(block, { isInsertion: true, suggestion }));
      // An empty line keeps the place.
      delete there.attrs;
      delete there.children;
      there.type = "paragraph";
      there.content = [];
      there.suggestion = { kind: "remove", suggestion, author, moved: here.id };
    }
  }
}

function pairsOf(from: readonly MutableBlock[], to: readonly MutableBlock[], suggestion: string, pictureParts: PictureParts): (readonly [MutableBlock, MutableBlock])[] | undefined {
  // A comment left on the text where it was keeps its place, so that text stays.
  const isCommented = (block: MutableBlock): boolean => block.children?.some(isCommented) || block.content?.some((inline) => inline.marks?.some(({ type }) => type === COMMENT_MARK)) || false;
  if (from.some(isCommented)) return undefined;
  if (from.length !== to.length || !from.every((block, index) => isSameContent(block, to[index]!, suggestion, pictureParts))) return undefined;
  return from.map((block, index) => [block, to[index]!] as const);
}

/** Whether a block reads the same where it was as where it is, but for what was typed in it since the move. */
function isSameContent(there: MutableBlock, here: MutableBlock, suggestion: string, pictureParts: PictureParts): boolean {
  if (there.content && here.content) return isSameText(there.content, here.content, suggestion);
  if (there.type !== here.type) return false;
  if (there.type === "image") {
    // By the part of the file: a small file can show one large picture many times.
    const { src: _there, ...looks } = there.attrs ?? {};
    const { src: _here, ...looksHere } = here.attrs ?? {};
    const part = pictureParts.get(there);
    return part !== undefined && part === pictureParts.get(here) && JSON.stringify(looks) === JSON.stringify(looksHere);
  }
  if (!there.children || !here.children) return !there.children && !here.children && JSON.stringify(there.attrs) === JSON.stringify(here.attrs);
  return there.children.length === here.children.length && there.children.every((child, index) => isSameContent(child, here.children![index]!, suggestion, pictureParts));
}

/** Whether text reads and looks the same at both places, but for review marks. */
function isSameText(there: readonly Inline[], here: readonly Inline[], suggestion: string): boolean {
  const before = withoutReview(there, undefined);
  const after = withoutReview(here, suggestion);
  return before.length === after.length && before.every((inline, index) => isSameInline(inline, after[index]!));
}

/** The text without review marks, and without what a suggestion other than the move put in. */
function withoutReview(content: readonly Inline[], moved: string | undefined): Inline[] {
  const kept: Inline[] = [];
  for (const { marks, ...inline } of content) {
    const insertion = marks?.find((mark) => mark.type === INSERTION_MARK);
    if (insertion && insertion.attrs!.suggestion !== moved) continue;
    const looks = marks?.filter(({ type }) => type !== INSERTION_MARK && type !== DELETION_MARK && type !== COMMENT_MARK) ?? [];
    kept.push(looks.length > 0 ? { ...inline, marks: looks } : inline);
  }
  return normalizeInlines(kept);
}

function isSameInline(a: Inline, b: Inline): boolean {
  if (isTextRun(a) !== isTextRun(b) || !sameMarks(a.marks, b.marks)) return false;
  return isTextRun(a) ? a.text === (b as typeof a).text : JSON.stringify(a) === JSON.stringify(b);
}

/** The blocks without children in a block, or the block itself; a table counts as one. */
function leavesOf(block: MutableBlock): MutableBlock[] {
  return block.children && groupTypes.has(block.type) ? block.children.flatMap(leavesOf) : [block];
}

/**
 * Marks a list, item or quote as new when it only holds what came into it, as the outermost one that does, and an item
 * that starts with what was split off. Rejecting takes it away and keeps the blocks that came from elsewhere.
 */
function holdArrivals(roots: readonly MutableBlock[]): void {
  /** What brought everything in a container there, when that is one suggestion. */
  const arrivals = new Map<MutableBlock, BlockSuggestion>();
  const arrivalOf = (block: MutableBlock): BlockSuggestion | undefined => {
    if (block.suggestion) return /^(insert|move|split)$/.test(block.suggestion.kind) ? block.suggestion : undefined;
    return arrivals.get(block);
  };
  const find = (block: MutableBlock): void => {
    if (!block.children || block.children.length === 0) return;
    for (const child of block.children) find(child);
    if (!groupTypes.has(block.type) || block.suggestion) return;
    const first = arrivalOf(block.children[0]!);
    if (first && block.children.every((child) => arrivalOf(child)?.suggestion === first.suggestion)) arrivals.set(block, first);
  };
  const mark = (block: MutableBlock, isInNew: boolean): void => {
    const start = block.children?.[0]?.suggestion;
    const isSplitItem = !block.suggestion && (block.type === "list_item" || block.type === "task_item") && start?.kind === "split";
    const arrival = isInNew ? undefined : (arrivals.get(block) ?? (isSplitItem ? start : undefined));
    if (arrival) block.suggestion = { kind: "insert", suggestion: arrival.suggestion, author: arrival.author, holdsKept: true };
    for (const child of block.children ?? []) mark(child, isInNew || arrivals.has(block));
  };
  for (const block of roots) {
    find(block);
    mark(block, false);
  }
}

function eachBlockIn(block: MutableBlock, visit: (block: MutableBlock) => void): void {
  visit(block);
  for (const child of block.children ?? []) eachBlockIn(child, visit);
}

/** Takes a suggestion's mark off a block's text, once the block itself has the suggestion. */
function withoutMark(block: MutableBlock, { isInsertion, suggestion }: Pick<Revision, "isInsertion" | "suggestion">): void {
  if (!block.content) return;
  const type = isInsertion ? INSERTION_MARK : DELETION_MARK;
  const isOwn = (mark: Mark) => mark.type === type && mark.attrs?.suggestion === suggestion;
  if (!block.content.some((inline) => inline.marks?.some(isOwn))) return;
  block.content = normalizeInlines(
    block.content.map((inline): Inline => {
      if (!inline.marks?.some(isOwn)) return inline;
      const { marks, ...rest } = inline;
      const others = marks.filter((mark) => !isOwn(mark));
      return others.length > 0 ? { ...rest, marks: others } : rest;
    }),
  );
}
