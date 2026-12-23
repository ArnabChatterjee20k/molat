// Agent operations for a deck: the outline of a document's slides, one slide read, and one slide's
// title or body replaced. Plain JSON in and out, like the engine's agent operations; an update is
// planned as a patch for `runAgentEdit`, so it is one transaction: one undo step, and it syncs.
import {
  agentLimits,
  blockHash,
  contentLength,
  contentText,
  createBlockId,
  DELETION_MARK,
  fail,
  findBlock,
  INSERTION_MARK,
  MAX_NESTING,
  nestingProblem,
  ok,
  readDoc,
  topLevelHash,
  withoutFormerPlaces,
  withSuggestionsResolved,
  type AgentBlock,
  type Block,
  type BlockId,
  type Doc,
  type Operation,
  type Result,
} from "@molat/engine";
import { isSplitHeading, slideTitleText, splitLevelOf, toSlides, type Slide, type SlideOptions } from "./slides.ts";

/** The most characters a slide title set by an agent may have. */
export const maxSlideTitleLength = 1000;

/** One slide in the outline. */
export interface SlideOutlineEntry {
  readonly index: number;
  readonly id: BlockId;
  /** The title as plain text ("" without a title). */
  readonly title: string;
  readonly titleBlockId: BlockId | null;
  /** Top-level blocks shown under the title. */
  readonly bodyBlockIds: readonly BlockId[];
  /** Every top-level block of the slide, in document order, including notes and rules. */
  readonly blockIds: readonly BlockId[];
  readonly hasNotes: boolean;
  /**
   * True when suggestions are pending on the slide's text or blocks. Slides show the document without them, as the audience
   * sees it; `readDoc` shows what is suggested. Absent otherwise.
   */
  readonly hasSuggestions?: true;
  /** True when `blockIds` and `bodyBlockIds` were cut at `maxSlideIds`; read the slide's blocks with `readDoc` pages. Absent otherwise. */
  readonly idsTruncated?: true;
}

export interface SlideOutline {
  readonly slides: readonly SlideOutlineEntry[];
  /** Slides in the whole deck. */
  readonly total: number;
  /** Headings at this level or above start these slides: the one asked for, or the one chosen for the document. */
  readonly headingLevel: number;
  /** Pass as `from` to read the next page. Absent on the last page. */
  readonly next?: number;
  /** The hash of the top level, to compare between reads. */
  readonly rootHash: string;
}

export interface SlideRead {
  readonly slide: SlideOutlineEntry;
  /** The title and body blocks, then the notes, as agents read blocks (with hashes). Cut off at `agentLimits.readBlocks`. */
  readonly title: AgentBlock | null;
  readonly body: readonly AgentBlock[];
  readonly notes: readonly AgentBlock[];
  readonly isTruncated: boolean;
  /** Hashes of the title and body blocks and everything nested in them, and `$root`: pass as `expectedBlocks` of an update. */
  readonly expectedBlocks: Readonly<Record<string, string>>;
}

const outlinePageSize = 500;
/** The most top-level block ids one outline page, or one slide read, lists in `blockIds` (the same as a `readDoc` page). */
export const maxSlideIds = agentLimits.readBlocks;

/** Reads the deck options from a request about `original`, a document without suggestions, or says what is wrong with them. */
function readOptions(request: Readonly<Record<string, unknown>>, original: Doc): Result<Required<SlideOptions>> {
  const { headingLevel = splitLevelOf(original.blocks), splitOnRule = true, notesType = "notes" } = request;
  if (typeof headingLevel !== "number" || !Number.isInteger(headingLevel) || headingLevel < 1 || headingLevel > 6) {
    return fail("invalid_request", "headingLevel must be an integer from 1 to 6.", "Pass a level from 1 to 6, or leave it out.");
  }
  if (typeof splitOnRule !== "boolean") return fail("invalid_request", "splitOnRule must be true or false.", "Pass a boolean, or leave it out.");
  if (typeof notesType !== "string" || notesType === "" || notesType.length > 100) {
    return fail("invalid_request", "notesType must be a block type name.", 'Pass a type such as "notes", or leave it out.');
  }
  return ok({ headingLevel, splitOnRule, notesType });
}

/** The slide as the outline lists it, with at most `maxSlideIds` ids in `blockIds` (and so in `bodyBlockIds`). */
function entryOf(slide: Slide, notesType: string, suggested: ReadonlySet<number>): SlideOutlineEntry {
  const isCut = slide.blockIds.length > maxSlideIds;
  const blockIds = isCut ? slide.blockIds.slice(0, maxSlideIds) : slide.blockIds;
  const listed = isCut ? new Set(blockIds) : null;
  const bodyBlockIds: BlockId[] = [];
  for (const block of slide.body) {
    if (listed && !listed.has(block.id)) break;
    bodyBlockIds.push(block.id);
  }
  return {
    index: slide.index,
    id: slide.id,
    title: slideTitleText(slide),
    titleBlockId: slide.title?.id ?? null,
    bodyBlockIds,
    blockIds,
    hasNotes: slide.notes.some((block) => block.type === notesType),
    ...(suggested.has(slide.index) ? { hasSuggestions: true as const } : {}),
    ...(isCut ? { idsTruncated: true as const } : {}),
  };
}

/** Whether a block or anything in it has a pending suggestion, on its text or on itself. */
function isSuggestedIn(root: Block): boolean {
  const stack: Block[] = [root];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.suggestion !== undefined || block.content?.some((inline) => inline.marks?.some(({ type }) => type === INSERTION_MARK || type === DELETION_MARK))) return true;
    for (const child of block.children ?? []) stack.push(child);
  }
  return false;
}

/**
 * The slides (by index) with a pending suggestion among their blocks as the document has them now. A suggested block
 * counts for its own slide and for those of the blocks that were moved into it or away from it (a suggested quote around
 * a slide's heading, say); one that has none of them, for the slide before it. `original` is the document without
 * suggestions. Linear in the document.
 */
function slidesWithSuggestions(doc: Doc, original: Doc, slides: readonly Slide[]): ReadonlySet<number> {
  const suggested = new Set<number>();
  if (original === doc) return suggested;
  const slideOf = new Map<BlockId, number>();
  for (const slide of slides) for (const id of slide.blockIds) slideOf.set(id, slide.index);
  /** The slide of a block, or of the moved block whose former place it keeps. */
  const slideWith = ({ id, suggestion }: Block): number | undefined => slideOf.get(id) ?? (suggestion?.moved === undefined ? undefined : slideOf.get(suggestion.moved));
  let index = 0;
  for (const block of doc.blocks) {
    // A moved block stands among another slide's blocks; its former place is still in its own.
    if (block.suggestion?.kind !== "move") index = slideWith(block) ?? index;
    if (!isSuggestedIn(block)) continue;
    let isOnSlide = false;
    const stack: Block[] = [block];
    while (stack.length > 0) {
      const next = stack.pop()!;
      const slide = slideWith(next);
      if (slide !== undefined) {
        suggested.add(slide);
        isOnSlide = true;
      }
      for (const child of next.children ?? []) stack.push(child);
    }
    if (!isOnSlide) suggested.add(index);
  }
  return suggested;
}

function isRequest(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The deck's slides: index, id, title, block ids and whether there are speaker notes. Takes
 * `headingLevel`, `splitOnRule` and `notesType` as `toSlides` does, and pages with `from` (a slide
 * index) and `limit` (1 to 500, the default). A page also ends before its `blockIds` would pass
 * `maxSlideIds` in all; a first slide with more has its ids cut (`idsTruncated`).
 */
export function slidesOutline(doc: Doc, request: Readonly<Record<string, unknown>> = {}): Result<SlideOutline> {
  if (!isRequest(request)) return fail("invalid_request", "A slides outline request must be a JSON object.", "Pass an object, or nothing.");
  const original = withSuggestionsResolved(doc, "original");
  const options = readOptions(request, original);
  if (!options.ok) return options;
  const { from = 0, limit = outlinePageSize } = request;
  if (typeof from !== "number" || !Number.isInteger(from) || from < 0) return fail("invalid_request", "from must be a slide index of 0 or more.", "Pass the next value of the previous page.");
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > outlinePageSize) {
    return fail("invalid_request", `limit must be an integer from 1 to ${outlinePageSize}.`, `Pass a limit from 1 to ${outlinePageSize}, or leave it out.`);
  }
  const slides = toSlides(original, options.value);
  const suggested = slidesWithSuggestions(doc, original, slides);
  const page: SlideOutlineEntry[] = [];
  let idsLeft = maxSlideIds;
  for (let at = from; at < Math.min(from + limit, slides.length); at++) {
    const slide = slides[at]!;
    if (page.length > 0 && slide.blockIds.length > idsLeft) break;
    const entry = entryOf(slide, options.value.notesType, suggested);
    idsLeft -= entry.blockIds.length;
    page.push(entry);
  }
  const next = from + page.length < slides.length ? from + page.length : undefined;
  return ok({ slides: page, total: slides.length, headingLevel: options.value.headingLevel, ...(next !== undefined ? { next } : {}), rootHash: topLevelHash(doc) });
}

function slideAt(doc: Doc, request: Readonly<Record<string, unknown>>): Result<{ slide: Slide; slides: readonly Slide[]; original: Doc; options: Required<SlideOptions> }> {
  const original = withSuggestionsResolved(doc, "original");
  const options = readOptions(request, original);
  if (!options.ok) return options;
  const { index } = request;
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) return fail("invalid_request", "index must be a slide index of 0 or more.", "Take an index from slides_outline.");
  const slides = toSlides(original, options.value);
  const slide = slides[index];
  if (!slide) return fail("slide_not_found", `The deck has ${slides.length} slides; there is no slide ${index}.`, "Take an index from slides_outline.", { index, total: slides.length });
  return ok({ slide, slides, original, options: options.value });
}

/** Hashes of the stored blocks with these ids, and of all they hold: a slide's copies leave out what isn't shown on it. */
function hashesOf(doc: Doc, blocks: readonly Block[], into: Record<string, string>, max: number): void {
  const stack: Block[] = blocks.map((block) => findBlock(doc, block.id) ?? block).reverse();
  let count = 0;
  while (stack.length > 0 && count < max) {
    const block = stack.pop()!;
    into[block.id] = blockHash(block);
    count++;
    if (block.children) for (let i = block.children.length - 1; i >= 0; i--) stack.push(block.children[i]!);
  }
}

/** Whether the blocks, with everything nested in them, are more than `max`. Stops as soon as they are. */
function countsMoreThan(blocks: readonly Block[], max: number): boolean {
  const stack: Block[] = [...blocks];
  let count = 0;
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (++count > max) return true;
    if (block.children) for (const child of block.children) stack.push(child);
  }
  return false;
}

/** Reads one slide by index as the audience sees it, without pending suggestions, with the hashes an update needs. */
export function readSlide(doc: Doc, request: Readonly<Record<string, unknown>>): Result<SlideRead> {
  if (!isRequest(request)) return fail("invalid_request", "A slide read request must be a JSON object.", "Pass an object with index.");
  const found = slideAt(doc, request);
  if (!found.ok) return found;
  const { slide, slides, original, options } = found.value;
  const shown = [...(slide.title ? [slide.title] : []), ...slide.body, ...slide.notes];
  const blockIds = shown.slice(0, agentLimits.readBlocks).map((block) => block.id);
  const read = readDoc(original, { blockIds });
  if (!read.ok) return read;
  const views = new Map(read.value.blocks.map((view) => [view.id, view]));
  if (original !== doc) {
    // What the slide shows, with the hash and the place edits need: those of the block as the document has it now.
    const now = readDoc(doc, { blockIds });
    if (!now.ok) return now;
    for (const { id, parentId, index, hash } of now.value.blocks) views.set(id, { ...views.get(id)!, parentId, index, hash });
  }
  const viewsOf = (blocks: readonly Block[]) => blocks.flatMap((block) => views.get(block.id) ?? []);
  const expectedBlocks: Record<string, string> = { $root: topLevelHash(doc) };
  // The title comes first, so a title update always has its hash; `$root` takes one of the entries an edit may give.
  hashesOf(doc, [...(slide.title ? [slide.title] : []), ...slide.body], expectedBlocks, agentLimits.expectedBlocks - 1);
  return ok({
    slide: entryOf(slide, options.notesType, slidesWithSuggestions(doc, original, slides)),
    title: slide.title ? (views.get(slide.title.id) ?? null) : null,
    body: viewsOf(slide.body),
    notes: viewsOf(slide.notes),
    isTruncated: shown.length > agentLimits.readBlocks,
    expectedBlocks,
  });
}

/** A block an agent sends as a slide's body, with fresh ids where it leaves them out. */
function blockOf(input: unknown, doc: Doc, taken: Set<string>, budget: { left: number }): Result<Block> {
  if (!isRequest(input) || typeof input.type !== "string" || input.type === "") return fail("invalid_request", "Each body block is an object with a type.", "See the BlockInput type.");
  if (--budget.left < 0) return fail("too_large", `The body holds more than ${agentLimits.insertBlocks} blocks.`, "Update the slide in parts.", { field: "body", max: agentLimits.insertBlocks });
  let id: string;
  if (input.id === undefined) {
    id = createBlockId((candidate) => taken.has(candidate) || findBlock(doc, candidate) !== undefined);
  } else if (typeof input.id === "string") {
    id = input.id;
  } else {
    return fail("invalid_request", "A block id is a string.", "Pass a string, or leave id out.");
  }
  taken.add(id);
  let children: Block[] | undefined;
  if (input.children !== undefined) {
    if (!Array.isArray(input.children)) return fail("invalid_request", "children must be a list of blocks.", "See the BlockInput type.");
    children = [];
    for (const child of input.children) {
      const made = blockOf(child, doc, taken, budget);
      if (!made.ok) return made;
      children.push(made.value);
    }
  }
  const { attrs, content, extra } = input;
  return ok({ id, type: input.type, ...(attrs !== undefined ? { attrs } : {}), ...(content !== undefined ? { content } : {}), ...(children ? { children } : {}), ...(extra !== undefined ? { extra } : {}) } as unknown as Block);
}

/**
 * Plans the replacement of one slide's title text (the heading is added when the slide has none),
 * its body blocks (all of them are replaced; notes and rules stay), or both. The result is a `patch`
 * request for `runAgentEdit`: pass `expectedBlocks` from `readSlide`. Body blocks that would split
 * the deck (a heading at the split level, a rule, notes) are refused, so the slide stays one slide.
 * So is replacing a title or body with suggestions pending on it: they would be lost, and the read didn't show them.
 */
export function planSlideUpdate(doc: Doc, request: Readonly<Record<string, unknown>>): Result<Readonly<Record<string, unknown>>> {
  if (!isRequest(request)) return fail("invalid_request", "A slide update request must be a JSON object.", "Pass an object with index and title or body.");
  const found = slideAt(doc, request);
  if (!found.ok) return found;
  const { slide, slides, original, options } = found.value;
  const { title, body, expectedBlocks, dryRun } = request;
  if (title === undefined && body === undefined) return fail("invalid_request", "Give the new title, the new body, or both.", "Pass title (text) and/or body (a list of blocks).");
  if (title !== undefined && (typeof title !== "string" || title.length > maxSlideTitleLength)) {
    return fail("invalid_request", `title must be text of at most ${maxSlideTitleLength} characters.`, "Pass the title as a string.");
  }
  const newBody: Block[] = [];
  if (body !== undefined) {
    if (!Array.isArray(body)) return fail("invalid_request", "body must be a list of blocks.", "Pass an array of blocks, empty to clear the body.");
    if (body.length > agentLimits.patchOps) return fail("too_large", `"body" holds more than ${agentLimits.patchOps} items.`, "Update the slide in parts.", { field: "body", max: agentLimits.patchOps });
    if (body.length === 0 && !slide.title && title === undefined) {
      return fail("invalid_request", "Clearing the body of a slide without a title would remove the slide: what is left joins a slide next to it.", "Give a title as well, or keep at least one body block.");
    }
    // Every old body block and everything in it needs a hash, beside `$root` and the title's; each old and new body block is one op, beside up to two for the title.
    const hashesLeft = agentLimits.expectedBlocks - 1 - (slide.title ? 1 : 0);
    const opsLeft = agentLimits.patchOps - (title !== undefined ? 2 : 0);
    if (countsMoreThan(slide.body, hashesLeft) || slide.body.length + body.length > opsLeft) {
      return fail(
        "too_large",
        "The slide's body is too large to replace in one update.",
        `Change the title alone, or edit the body's blocks in parts: one update replaces at most ${hashesLeft} blocks, counting what they hold, and writes at most ${opsLeft} blocks old and new.`,
        { field: "body", max: Math.min(hashesLeft, opsLeft) },
      );
    }
    const problem = nestingProblem(body, MAX_NESTING);
    if (problem) return fail(problem === "too_deep" ? "too_deep" : "invalid_request", problem === "too_deep" ? "The body nests too deeply." : "The body has a list with a hole.", "Send flatter blocks.");
    const taken = new Set<string>();
    const budget = { left: agentLimits.insertBlocks };
    for (const input of body) {
      const made = blockOf(input, doc, taken, budget);
      if (!made.ok) return made;
      if (isSplitHeading(made.value, options.headingLevel) || (options.splitOnRule && made.value.type === "horizontal_rule") || made.value.type === options.notesType) {
        return fail("invalid_request", `A ${made.value.type} block would start a new slide or hold speaker notes.`, "Leave it out of the body; change the title with title.", { type: made.value.type });
      }
      newBody.push(made.value);
    }
    // Without a level in the request the document decides it, and new headings can change what it decides.
    const replaced = new Set(slide.body);
    if (request.headingLevel === undefined && splitLevelOf([...original.blocks.filter((block) => !replaced.has(block)), ...newBody]) !== options.headingLevel) {
      return fail("invalid_request", "The body's headings would start new slides, as the document would then have several at one level.", `Pass headingLevel: ${options.headingLevel} to keep them on this slide where a deck is made with that level, or use other blocks.`, { type: "heading" });
    }
  }

  // A title someone suggested to break in two is only part of what the slide shows, and has no suggestion on it itself.
  const titleNow = slide.title ? findBlock(doc, slide.title.id) : undefined;
  const isTitleSuggested = titleNow !== undefined && (isSuggestedIn(titleNow) || contentText(titleNow.content ?? []) !== contentText(slide.title!.content ?? []));
  // A new title goes before the slide's first block, which isn't in its place on the slide while it is suggested to move.
  const firstId = slide.body[0]?.id ?? slide.blockIds[0]!;
  const firstNow = doc.blocks.find((block) => block.id === firstId);
  const isFirstMoved = firstNow === undefined || firstNow.suggestion?.kind === "move";
  if ((title !== undefined && (slide.title ? isTitleSuggested : isFirstMoved)) || (body !== undefined && slidesWithSuggestions(doc, original, slides).has(slide.index))) {
    return fail("suggestions_pending", `Slide ${slide.index} has pending suggestions, which this update would remove.`, "Have them accepted or rejected first, or read the blocks with readDoc and edit them one by one.", { index: slide.index });
  }

  // Indexes count what a read shows, as every index an agent sends does.
  const topLevel = new Map(withoutFormerPlaces(doc).blocks.map((block, index) => [block.id, index]));
  const indexOf = (block: Block) => topLevel.get(block.id)!;
  const anchor = slide.body[0] ? indexOf(slide.body[0]) : slide.title ? indexOf(slide.title) + 1 : topLevel.get(slide.blockIds[0]!)!;
  const ops: Operation[] = [];
  if (title !== undefined && slide.title) {
    const length = contentLength(slide.title.content ?? []);
    if (length > 0) ops.push({ type: "remove_inline", blockId: slide.title.id, offset: 0, length });
    if (title !== "") ops.push({ type: "insert_inline", blockId: slide.title.id, offset: 0, inlines: [{ text: title }] });
  }
  if (body !== undefined) for (const block of slide.body) ops.push({ type: "remove_block", blockId: block.id });
  let at = anchor;
  if (title !== undefined && !slide.title) {
    const heading: Block = { id: createBlockId((candidate) => findBlock(doc, candidate) !== undefined), type: "heading", attrs: { level: options.headingLevel }, content: title === "" ? [] : [{ text: title }] };
    ops.push({ type: "insert_block", parentId: null, index: at++, block: heading });
  }
  if (body !== undefined) for (const block of newBody) ops.push({ type: "insert_block", parentId: null, index: at++, block });
  return ok({ kind: "patch", ops, expectedBlocks, ...(dryRun !== undefined ? { dryRun } : {}) });
}
