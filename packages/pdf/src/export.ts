// Molat Doc → PDF: load images, lay out blocks, split into pages, add header and footer, write the file.
import type { Block, Doc } from "@molat/engine";
import { isSafeImageUrl } from "@molat/engine";
import { createFontSet, type PdfFonts } from "./fonts/faces.ts";
import { decodeImage, fromDataUrl, maxPixels, type ImageBytes, type PdfImage } from "./image.ts";
import { layoutBlocks, type Fragment, type PlacedImageSource } from "./layout/blocks.ts";
import { inlineText, layoutLines, plainText } from "./layout/lines.ts";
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

/** Thrown for a document the export won't take on: nested too deep, or too much text. */
export class PdfExportError extends Error {
  override readonly name = "PdfExportError";
  readonly code: "too_deep" | "too_large";
  /** What the caller can do about it. */
  readonly fix: string;

  constructor(code: PdfExportError["code"], message: string, fix: string) {
    super(message);
    this.code = code;
    this.fix = fix;
  }
}

/** Blocks nested deeper than this are refused; layout recurses once per level. */
export const maxBlockDepth = 100;
/** Characters of text in one document, about 1,000 full pages. */
export const maxTextLength = 2_000_000;

/** Writes a Molat document as a PDF file. Runs in Node, Bun, browsers and workers. */
export async function exportPdf(doc: Doc, options: PdfExportOptions = {}): Promise<Uint8Array> {
  checkSize(doc);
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

/** Walks the tree with an explicit stack, so a hostile document can't overflow the call stack before it is refused. */
function checkSize(doc: Doc): void {
  const stack: { blocks: readonly Block[]; depth: number }[] = [{ blocks: doc.blocks, depth: 1 }];
  let length = 0;
  while (stack.length > 0) {
    const { blocks, depth } = stack.pop()!;
    if (depth > maxBlockDepth) {
      throw new PdfExportError("too_deep", `Blocks are nested more than ${maxBlockDepth} levels deep`, "Flatten the nesting before exporting.");
    }
    for (const block of blocks) {
      for (const inline of block.content ?? []) {
        // Atoms count by the label they draw, so a mention can't carry unbounded text past this check.
        length += inlineText(inline).length;
      }
      if (block.children) stack.push({ blocks: block.children, depth: depth + 1 });
    }
    if (length > maxTextLength) {
      throw new PdfExportError("too_large", `The document has more than ${maxTextLength} characters of text`, "Export it in parts.");
    }
  }
}

function firstHeadingText(blocks: readonly Block[]): string | undefined {
  // Depth first, in document order, with an explicit stack.
  const stack: Block[] = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.type === "heading") {
      const text = plainText(block.content ?? []);
      if (text) return text;
    }
    if (block.children) for (let k = block.children.length - 1; k >= 0; k--) stack.push(block.children[k]!);
  }
  return undefined;
}

/** How many images `loadImage` fetches at once. */
const imageLoadConcurrency = 4;

/** Image file bytes one export loads, in total. */
export const maxImageBytes = 128 * 1024 * 1024;
/** PNG pixels one export decodes, in total: four images at the per-image limit. */
export const maxImagePixels = 4 * maxPixels;

async function loadImages(
  blocks: readonly Block[],
  loadImage: NonNullable<PdfExportOptions["loadImage"]>,
): Promise<{ images: PdfImage[]; sources: Map<string, PlacedImageSource> }> {
  // Depth first, in document order, with an explicit stack.
  const sources = new Set<string>();
  const stack: Block[] = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    const src = block.type === "image" ? block.attrs?.src : undefined;
    if (typeof src === "string" && src && isSafeImageUrl(src)) sources.add(src);
    if (block.children) for (let k = block.children.length - 1; k >= 0; k--) stack.push(block.children[k]!);
  }
  const list = [...sources];
  let loadedBytes = 0;
  const loaded = await mapWithLimit(list, imageLoadConcurrency, async (src) => {
    const image = await loadImage(src);
    loadedBytes += image?.bytes.length ?? 0;
    if (loadedBytes > maxImageBytes) {
      throw new PdfExportError("too_large", `The document's images are larger than ${maxImageBytes} bytes in total`, "Use fewer or smaller images.");
    }
    return image;
  });
  // Decode one at a time, in document order, so only one image is being expanded at once.
  const images: PdfImage[] = [];
  const placed = new Map<string, PlacedImageSource>();
  let decodedPixels = 0;
  for (const [index, src] of list.entries()) {
    const bytes = loaded[index];
    const image = bytes ? await decodeImage(bytes.bytes) : null;
    if (!image) continue;
    if (image.kind === "pixels") decodedPixels += image.width * image.height;
    if (decodedPixels > maxImagePixels) {
      throw new PdfExportError("too_large", `The document's PNG images have more than ${maxImagePixels} pixels in total`, "Use fewer or smaller images.");
    }
    placed.set(src, { index: images.length, width: image.width, height: image.height });
    images.push(image);
  }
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
