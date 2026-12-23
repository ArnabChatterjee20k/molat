// Molat Doc → PDF with one 16:9 page per slide. Slides come from toSlides, the same split as the
// presentation element and the PPTX export. Speaker notes are drawn only on notes pages, when asked for.
import { resolveChartSources } from "@molat/charts";
import { withSuggestionsResolved } from "@molat/engine";
import type { Block, Doc } from "@molat/engine";
import { slideTitleText, toSlides, type Slide } from "@molat/present";
import { createFontSet } from "./fonts/faces.ts";
import { checkExportSize, imageAlts, loadImages, marginsOf, maxTextLength, pageText, type PdfExportOptions } from "./export.ts";
import { fromDataUrl } from "./image.ts";
import { layoutBlocks, type ImageSkipReason, type StructNode } from "./layout/blocks.ts";
import { paginate } from "./layout/pages.ts";
import { writeDocument, type PageItem } from "./pdf/document.ts";

export interface SlidesPdfOptions extends Omit<PdfExportOptions, "pageSize"> {
  /** Headings at this level (1 to 6, default 1) start slides, as in the presentation element. */
  readonly headingLevel?: number;
  /** Top-level blocks of this type are speaker notes, and are left out of the slides. Default "notes". */
  readonly notesType?: string;
  /** Adds a page after each slide that has speaker notes, with the notes on it in smaller type. Default false. */
  readonly notesPages?: boolean;
}

/** A slide page is 16:9, 13.33 by 7.5 inches. */
export const slidePageSize = { width: 960, height: 540 } as const;
/** Body text size in points, unless the slide holds more than fits. */
const slideFontSize = 20;
/** Notes pages set their text this much smaller than the slides. */
const notesScale = 0.7;
/** A slide with more than fits is set smaller, down to this size; what still does not fit is cut off. */
const smallestSlideFontSize = 8;
const slideMargin = 48;
/** The share of the page a chart is high, as on screen. */
const chartHeight = 0.62;
/** A slide taller than this many pages is cut off at the base size without trying smaller type. */
const maxOverflow = 6;

/**
 * Writes a Molat document as a PDF with one 16:9 page per slide: the title, then the body blocks. A slide
 * with more than fits is set in smaller type, and cut off at the page's end if it is still too long.
 * Images are scaled into the page. With `notesPages`, each slide with speaker notes is followed by a
 * page of its notes. Bounded like `exportPdf`: it refuses a document nested too deep (`too_deep`) or
 * holding too much text (`too_large`). A `headingLevel` or `fontSize` out of range reads as the default.
 */
export async function exportSlidesPdf(input: Doc, options: SlidesPdfOptions = {}): Promise<Uint8Array> {
  checkExportSize(input);
  // As in exportPdf: a chart that follows a table is drawn with the table's data as it is now.
  const doc = resolveChartSources(withSuggestionsResolved(input, options.suggestions ?? "original"), { maxCharacters: maxTextLength });
  checkExportSize(doc);
  const level = options.headingLevel;
  const slides = toSlides(doc, {
    headingLevel: typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1,
    ...(options.notesType ? { notesType: options.notesType } : {}),
  });
  const page = slidePageSize;
  const margins = marginsOf(options.margins ?? slideMargin, page);
  const size = options.fontSize;
  const baseSize = typeof size === "number" && size >= 4 && size <= 72 ? size : slideFontSize;
  const fonts = createFontSet(options.fonts);
  const alts = imageAlts(doc.blocks);
  const reportSkipped = (src: string, reason: ImageSkipReason) => options.onImageSkipped?.({ src, alt: alts.get(src), reason });
  // A document with no blocks has no slides; it still gets one empty page.
  const pageContent: { blocks: Block[]; fontSize: number }[] = slides.length > 0 ? [] : [{ blocks: [], fontSize: baseSize }];
  for (const slide of slides) {
    pageContent.push({ blocks: blocksOnScreen(slide), fontSize: baseSize });
    const notes = options.notesPages === true ? notesOf(slide) : [];
    if (notes.length > 0) pageContent.push({ blocks: notes, fontSize: Math.max(4, baseSize * notesScale) });
  }
  const { sources, decoders, embedded } = await loadImages(pageContent.flatMap((content) => content.blocks), options.loadImage ?? fromDataUrl, reportSkipped);

  const column = { x: margins.left, width: page.width - margins.left - margins.right, height: page.height - margins.top - margins.bottom };
  const root: StructNode = { role: "Document", children: [] };
  const pageItems: PageItem[][] = [];
  for (const { blocks, fontSize: textSize } of pageContent) {
    // Images and charts are drawn at `share` of their size and at most that share of the page, so they shrink with the text.
    const layOut = (fontSize: number, share: number) => layoutBlocks(blocks, { fonts, images: sources, ...column, height: column.height * share, pictureScale: share, chartHeight: page.height * chartHeight, fontSize });
    let laid = layOut(textSize, 1);
    let pages = paginate(laid.fragments, column.height);
    if (pages.length > 1) {
      // Shrink everything in one step: height grows at least in step with the size, so this ratio fits.
      const height = laid.fragments.reduce((sum, fragment) => sum + fragment.spaceBefore + fragment.height, 0);
      const ratio = (column.height / height) * 0.97;
      const fitted = Math.max(Math.min(smallestSlideFontSize, textSize), textSize * ratio);
      // Text more than six times too tall would not fit even at the smallest size, so it is only cut off.
      if (ratio < 1 && height <= maxOverflow * column.height) {
        laid = layOut(fitted, Math.max(ratio, 0.1));
        pages = paginate(laid.fragments, column.height);
      }
    }
    for (const node of laid.root.children) root.children.push(node);
    pageItems.push(pages[0]!.map((item) => ({ ...item, top: margins.top + item.top })));
  }

  const count = pageItems.length;
  pageItems.forEach((items, index) => {
    const fill = (template: string) => template.replace(/\{page\}/g, String(index + 1)).replace(/\{pages\}/g, String(count));
    if (options.header) items.push(pageText(fill(options.header), margins.top / 2, column, baseSize, fonts));
    if (options.footer) items.push(pageText(fill(options.footer), page.height - margins.bottom / 2, column, baseSize, fonts));
  });

  return writeDocument({
    ...page,
    pages: pageItems,
    root,
    faces: fonts.faces,
    images: decoders,
    onImageUnreadable: (index) => reportSkipped(embedded[index]!, "unreadable"),
    metadata: {
      title: options.title ?? slides.map(slideTitleText).find((title) => title !== ""),
      author: options.author,
      subject: options.subject,
      keywords: options.keywords,
      lang: options.lang ?? "en",
      creationDate: options.creationDate,
    },
  });
}

/** What the slide's notes blocks hold, for its notes page: a container's blocks, or a text block's text as a paragraph. */
function notesOf(slide: Slide): Block[] {
  return slide.notes.flatMap((block): Block[] => {
    if (block.children && block.children.length > 0) return [...block.children];
    return block.content && block.content.length > 0 ? [{ id: block.id, type: "paragraph", content: block.content }] : [];
  });
}

/** The title as a level 1 heading, so every deck's titles look alike, then the body. Notes are left out. */
function blocksOnScreen(slide: Slide): Block[] {
  if (!slide.title) return [...slide.body];
  return [{ ...slide.title, attrs: { ...slide.title.attrs, level: 1 } }, ...slide.body];
}
