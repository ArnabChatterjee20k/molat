import { contentText, type Block, type BlockId, type Doc } from "@molat/engine";

/** One slide of a deck made from a document. */
export interface Slide {
  /** Position in the deck, from 0. */
  readonly index: number;
  /** The id of the slide's first block: stable while others edit, unlike the index. */
  readonly id: BlockId;
  /** The heading that starts the slide, if one does. */
  readonly title: Block | null;
  /** What the audience sees under the title. */
  readonly body: readonly Block[];
  /** Speaker notes: shown only in the presenter view. */
  readonly notes: readonly Block[];
  /**
   * Every top-level block that belongs to the slide, in document order: the title, the body,
   * the notes and the rule that started it. Each block of the document is in exactly one slide.
   */
  readonly blockIds: readonly BlockId[];
}

export interface SlideOptions {
  /**
   * Headings at this level or above start a new slide (1: only H1, 2: H1 and H2). Default 1.
   * Headings below it stay in the body.
   */
  readonly headingLevel?: number;
  /** Whether a horizontal rule starts a new slide. Default true. */
  readonly splitOnRule?: boolean;
  /** Top-level blocks of this type are speaker notes. Default "notes". */
  readonly notesType?: string;
}

/**
 * Splits a document into slides. A heading at `headingLevel` or above, or a horizontal rule, starts
 * a slide; the heading becomes its title. Blocks before the first split form a slide without a title.
 * Only top-level blocks split. One pass over the top-level blocks, so it suits very large documents.
 */
export function toSlides(doc: Doc, options: SlideOptions = {}): Slide[] {
  const headingLevel = options.headingLevel ?? 1;
  if (!Number.isInteger(headingLevel) || headingLevel < 1 || headingLevel > 6) {
    throw new RangeError(`headingLevel must be an integer from 1 to 6, got ${String(headingLevel)}`);
  }
  const splitOnRule = options.splitOnRule ?? true;
  const notesType = options.notesType ?? "notes";

  const slides: Slide[] = [];
  let current = openSlide();
  const close = () => {
    if (current.blockIds.length === 0) return;
    slides.push({ index: slides.length, id: current.blockIds[0]!, title: current.title, body: current.body, notes: current.notes, blockIds: current.blockIds });
  };

  for (const block of doc.blocks) {
    if (isSplitHeading(block, headingLevel)) {
      // A rule followed straight by a heading starts one slide, not an empty one and then another.
      if (current.title || current.body.length > 0 || current.notes.length > 0) {
        close();
        current = openSlide();
      }
      current.title = block;
    } else if (splitOnRule && block.type === "horizontal_rule") {
      if (!isEmpty(current)) {
        close();
        current = openSlide();
      }
    } else if (block.type === notesType) {
      current.notes.push(block);
    } else {
      current.body.push(block);
    }
    current.blockIds.push(block.id);
  }
  close();
  return slides;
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

function isEmpty(slide: OpenSlide): boolean {
  return !slide.title && slide.body.length === 0 && slide.notes.length === 0;
}

function isSplitHeading(block: Block, headingLevel: number): boolean {
  if (block.type !== "heading") return false;
  const level = block.attrs?.level;
  // The schema's default level is 1; a missing or invalid level reads as that.
  const effective = typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1;
  return effective <= headingLevel;
}
