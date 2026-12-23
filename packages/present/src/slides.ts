import { contentText, withSuggestionsResolved, type Block, type BlockId, type Doc } from "@molat/engine";

/** One slide of a deck made from a document. */
export interface Slide {
  /** Position in the deck, from 0. */
  readonly index: number;
  /**
   * The slide's id: its title's, else its first block on screen. It stays the same while others edit
   * around the slide (unlike the index), and when the rule before it is removed.
   */
  readonly id: BlockId;
  /** The heading that starts the slide, if one does. */
  readonly title: Block | null;
  /** What the audience sees under the title. */
  readonly body: readonly Block[];
  /** Speaker notes: shown only in the presenter view. */
  readonly notes: readonly Block[];
  /**
   * Every top-level block that belongs to the slide, in document order: the title, the body, the
   * notes and the rules around it. Each block of the document is in exactly one slide, but for blocks
   * that are only suggested.
   */
  readonly blockIds: readonly BlockId[];
}

export interface SlideOptions {
  /**
   * Headings at this level or above start a new slide (1: only H1, 2: H1 and H2). Headings below it stay in the
   * body. Default: the highest level that more than one top-level heading has, so a document with one title and
   * several H2 sections gives a title slide and a slide for each section; 1 when no level has more than one.
   */
  readonly headingLevel?: number;
  /** Whether a horizontal rule starts a new slide. Default true. */
  readonly splitOnRule?: boolean;
  /** Top-level blocks of this type are speaker notes. Default "notes". */
  readonly notesType?: string;
}

/**
 * Splits a document into slides, as it is without its pending suggestions: nobody has accepted them yet, so the
 * audience doesn't see them. For a deck with all of them made, pass `withSuggestionsResolved(doc, "accepted")`. A heading at `headingLevel`
 * or above (by default the highest level the document has more than once), or a horizontal rule, starts a slide; the heading becomes its title. Blocks before the first split form a slide without a title.
 * Only top-level blocks split. The audience never gets a blank slide: rules with nothing after them
 * join the slide before, and notes with nothing to show join the next slide (the previous one at the
 * end). A document with nothing on screen at all gives one slide that holds every block.
 * Linear in the document, so it suits very large documents.
 */
export function toSlides(doc: Doc, options: SlideOptions = {}): Slide[] {
  const { blocks } = withSuggestionsResolved(doc, "original");
  const headingLevel = options.headingLevel ?? splitLevelOf(blocks);
  if (!Number.isInteger(headingLevel) || headingLevel < 1 || headingLevel > 6) {
    throw new RangeError(`headingLevel must be an integer from 1 to 6, got ${String(headingLevel)}`);
  }
  const splitOnRule = options.splitOnRule ?? true;
  const notesType = options.notesType ?? "notes";

  // First pass: split as written. A part can hold only rules and notes, which shows nothing.
  const parts: OpenSlide[] = [];
  let current = openSlide();
  for (const block of blocks) {
    if (isSplitHeading(block, headingLevel)) {
      // A rule followed straight by a heading starts one slide, not an empty one and then another.
      if (current.title || current.body.length > 0 || current.notes.length > 0) {
        parts.push(current);
        current = openSlide();
      }
      current.title = block;
    } else if (splitOnRule && block.type === "horizontal_rule") {
      if (current.title || current.body.length > 0 || current.notes.length > 0) {
        parts.push(current);
        current = openSlide();
      }
    } else if (block.type === notesType) {
      current.notes.push(block);
    } else {
      current.body.push(block);
    }
    current.blockIds.push(block.id);
  }
  if (current.blockIds.length > 0) parts.push(current);

  // Second pass: fold parts with nothing to show into their neighbours, keeping document order.
  // Such a part is rules then notes. Its rules join the slide before (there is nothing in between),
  // and its notes are held for the next slide.
  const slides: OpenSlide[] = [];
  let held = openSlide();
  for (const part of parts) {
    if (part.title || part.body.length > 0) {
      if (held.blockIds.length > 0) {
        part.blockIds = held.blockIds.concat(part.blockIds);
        part.notes = held.notes.concat(part.notes);
        held = openSlide();
      }
      slides.push(part);
      continue;
    }
    const previous = slides.at(-1);
    const ruleCount = part.blockIds.length - part.notes.length;
    const rulesGoTo = previous && held.blockIds.length === 0 ? previous.blockIds : held.blockIds;
    for (let i = 0; i < ruleCount; i++) rulesGoTo.push(part.blockIds[i]!);
    for (let i = ruleCount; i < part.blockIds.length; i++) held.blockIds.push(part.blockIds[i]!);
    for (const note of part.notes) held.notes.push(note);
  }
  if (held.blockIds.length > 0) {
    const last = slides.at(-1);
    if (last) {
      for (const id of held.blockIds) last.blockIds.push(id);
      for (const note of held.notes) last.notes.push(note);
    } else {
      slides.push(held); // Nothing on screen anywhere: one slide still holds every block.
    }
  }

  return slides.map((s, index) => ({
    index,
    id: (s.title ?? s.body[0])?.id ?? s.blockIds[0]!,
    title: s.title,
    body: s.body,
    notes: s.notes,
    blockIds: s.blockIds,
  }));
}

/** The slide's title as plain text ("" without a title). Inline atoms are left out. */
export function slideTitleText(slide: Slide): string {
  return slide.title?.content ? contentText(slide.title.content).replace(/￼/g, "").trim() : "";
}

interface OpenSlide {
  title: Block | null;
  body: Block[];
  notes: Block[];
  blockIds: BlockId[];
}

function openSlide(): OpenSlide {
  return { title: null, body: [], notes: [], blockIds: [] };
}

/** The level that starts slides when none is given: the highest that more than one of these top-level headings has, else 1. */
export function splitLevelOf(blocks: readonly Block[]): number {
  const counts = [0, 0, 0, 0, 0, 0];
  for (const block of blocks) if (block.type === "heading") counts[levelOf(block) - 1]!++;
  const repeated = counts.findIndex((count) => count > 1);
  return repeated === -1 ? 1 : repeated + 1;
}

/** Whether a heading starts a slide at this level. */
export function isSplitHeading(block: Block, headingLevel: number): boolean {
  return block.type === "heading" && levelOf(block) <= headingLevel;
}

/** A heading's level. A missing or invalid one reads as 1, the schema's default. */
function levelOf(block: Block): number {
  const level = block.attrs?.level;
  return typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1;
}
