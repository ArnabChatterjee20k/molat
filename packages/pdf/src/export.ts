// Molat Doc → PDF: load images, lay out blocks, split into pages, add header and footer, write the file.
import type { Block, Doc, Inline } from "@molat/engine";
import { isSafeImageUrl, isTextRun } from "@molat/engine";
import { createFontSet, type PdfFonts } from "./fonts/faces.ts";
import { decodeImage, fromDataUrl, type ImageBytes, type PdfImage } from "./image.ts";
import { layoutBlocks, type Fragment, type PlacedImageSource } from "./layout/blocks.ts";
import { layoutLines } from "./layout/lines.ts";
import { colors } from "./layout/paint.ts";
import { paginate } from "./layout/pages.ts";
import { writeDocument, type PageItem } from "./pdf/document.ts";

/** Page sizes in points (1/72 inch). */
export const pageSizes = {
  A4: { width: 595.28, height: 841.89 },
  Letter: { width: 612, height: 792 },
} as const;

export interface PdfMargins {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface PdfExportOptions {
  /** "A4" (the default), "Letter", or a size in points. */
  readonly pageSize?: keyof typeof pageSizes | { readonly width: number; readonly height: number };
  /** Page margins in points: one number for all four sides, or each side. Default 54 (¾ inch). */
  readonly margins?: number | PdfMargins;
  /** Font files for each style. Without them text is set in Helvetica and Courier, which cover Western European text only. */
  readonly fonts?: PdfFonts;
  /** Body text size in points. Default 11. */
  readonly fontSize?: number;
  /** Text at the top and bottom of every page. `{page}` and `{pages}` become the page number and the page count. */
  readonly header?: string;
  readonly footer?: string;
  /** Document title. Defaults to the text of the first heading. */
  readonly title?: string;
  readonly author?: string;
  readonly subject?: string;
  readonly keywords?: string;
  /** Natural language of the text, as a BCP 47 tag. Default "en". */
  readonly lang?: string;
  /** Written as the creation date when given; left out by default so the same document gives the same bytes. */
  readonly creationDate?: Date;
  /**
   * Returns the bytes of an image block's `src`. The default reads `data:` URLs only. It is called only for sources
   * the shared image URL check allows (http, https, blob, relative, raster data URLs).
   * PNG and JPEG are drawn; images that return null or another format are left out.
   */
  readonly loadImage?: (src: string) => ImageBytes | null | Promise<ImageBytes | null>;
}

/** Writes a Molat document as a PDF file. Runs in Node, Bun, browsers and workers. */
export async function exportPdf(doc: Doc, options: PdfExportOptions = {}): Promise<Uint8Array> {
  const page = pageSizeOf(options.pageSize);
  const margins = marginsOf(options.margins, page);
  const fontSize = options.fontSize ?? 11;
  if (!(fontSize >= 4 && fontSize <= 72)) throw new RangeError(`fontSize must be between 4 and 72 points, got ${options.fontSize}`);
  const fonts = createFontSet(options.fonts);
  const { images, sources } = await loadImages(doc.blocks, options.loadImage ?? fromDataUrl);

  const column = { x: margins.left, width: page.width - margins.left - margins.right, height: page.height - margins.top - margins.bottom };
  const { fragments, root } = layoutBlocks(doc.blocks, { fonts, images: sources, ...column, fontSize });
  const pages = paginate(fragments, column.height);

  const pageItems: PageItem[][] = pages.map((placed, index) => {
    const items: PageItem[] = placed.map((item) => ({ ...item, top: margins.top + item.top }));
    const fill = (template: string) => template.replace(/\{page\}/g, String(index + 1)).replace(/\{pages\}/g, String(pages.length));
    if (options.header) items.push(pageText(fill(options.header), margins.top / 2, column, fontSize, fonts));
    if (options.footer) items.push(pageText(fill(options.footer), page.height - margins.bottom / 2, column, fontSize, fonts));
    return items;
  });

  return writeDocument({
    ...page,
    pages: pageItems,
    root,
    faces: fonts.faces,
    images,
    metadata: {
      title: options.title ?? firstHeadingText(doc.blocks),
      author: options.author,
      subject: options.subject,
      keywords: options.keywords,
      lang: options.lang ?? "en",
      creationDate: options.creationDate,
    },
  });
}

function pageSizeOf(size: PdfExportOptions["pageSize"]): { width: number; height: number } {
  if (size === undefined) return pageSizes.A4;
  if (typeof size === "string") {
    const named = pageSizes[size];
    if (!named) throw new RangeError(`Unknown page size "${size}"; use "A4", "Letter" or { width, height } in points`);
    return named;
  }
  const isValid = (n: number) => Number.isFinite(n) && n >= 72 && n <= 14400;
  if (!isValid(size.width) || !isValid(size.height)) throw new RangeError("Page width and height must be between 72 and 14400 points");
  return { width: size.width, height: size.height };
}

function marginsOf(margins: PdfExportOptions["margins"], page: { width: number; height: number }): PdfMargins {
  const all = margins ?? 54;
  const value = typeof all === "number" ? { top: all, right: all, bottom: all, left: all } : all;
  for (const side of [value.top, value.right, value.bottom, value.left]) {
    if (!Number.isFinite(side) || side < 0) throw new RangeError("Margins must be zero or more points");
  }
  // Leave at least an inch of room for text in each direction.
  if (page.width - value.left - value.right < 72 || page.height - value.top - value.bottom < 72) {
    throw new RangeError("Margins leave less than 72 points of room for text");
  }
  return value;
}

/**
 * A centered line of small gray text with its middle at `middle` points below the page top. Not part of the structure.
 * Text wider than the column is set smaller until it fits.
 */
function pageText(text: string, middle: number, column: { x: number; width: number }, fontSize: number, fonts: ReturnType<typeof createFontSet>): PageItem {
  const content = [{ text: text.replace(/\s+/g, " ") }];
  const setAt = (size: number) =>
    layoutLines(content, { size, lineHeight: 1.2, bold: false, italic: false, mono: false, color: colors.muted, wrap: "words" }, 0, Infinity, fonts)[0]!;
  const size = Math.max(6, fontSize * 0.8);
  let line = setAt(size);
  if (line.width > column.width) line = setAt((size * column.width) / line.width);
  const offset = column.x + Math.max(0, (column.width - line.width) / 2);
  const paints = line.paints.map((paint) => (paint.kind === "text" ? { ...paint, x: paint.x + offset, isArtifact: true } : paint));
  const fragment: Fragment = { height: line.height, spaceBefore: 0, keepWithPrevious: false, layers: [{ node: null, paints }], links: [], anchors: [], quoteBars: [] };
  return { fragment, top: middle - line.height / 2, space: 0 };
}

function firstHeadingText(blocks: readonly Block[]): string | undefined {
  for (const block of blocks) {
    if (block.type === "heading") {
      const text = plainText(block.content ?? []).trim();
      if (text) return text;
    }
    if (block.children) {
      const found = firstHeadingText(block.children);
      if (found) return found;
    }
  }
  return undefined;
}

function plainText(content: readonly Inline[]): string {
  return content.map((inline) => (isTextRun(inline) ? inline.text : "")).join("");
}

/** How many images `loadImage` fetches at once. */
const imageLoadConcurrency = 4;

async function loadImages(
  blocks: readonly Block[],
  loadImage: NonNullable<PdfExportOptions["loadImage"]>,
): Promise<{ images: PdfImage[]; sources: Map<string, PlacedImageSource> }> {
  const sources = new Set<string>();
  const collect = (list: readonly Block[]) => {
    for (const block of list) {
      const src = block.type === "image" ? block.attrs?.src : undefined;
      if (typeof src === "string" && src && isSafeImageUrl(src)) sources.add(src);
      if (block.children) collect(block.children);
    }
  };
  collect(blocks);
  const list = [...sources];
  const decoded = await mapWithLimit(list, imageLoadConcurrency, async (src) => {
    const bytes = await loadImage(src);
    return bytes ? decodeImage(bytes.bytes) : null;
  });
  // Image numbers follow document order, whatever order the loads finished in.
  const images: PdfImage[] = [];
  const placed = new Map<string, PlacedImageSource>();
  list.forEach((src, index) => {
    const image = decoded[index];
    if (!image) return;
    placed.set(src, { index: images.length, width: image.width, height: image.height });
    images.push(image);
  });
  return { images, sources: placed };
}

async function mapWithLimit<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await map(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
