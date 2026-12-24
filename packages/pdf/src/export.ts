// Molat Doc → PDF: load images, lay out blocks, split into pages, add header and footer, write the file.
import { loadChartFiles, type LoadChartFile, resolveChartSources } from "@molat/charts";
import type { Block, Doc } from "@molat/engine";
import { isMediaType, isSafeImageUrl, withContentsWritten, withSuggestionsResolved } from "@molat/engine";
import { loadEmojiPictures, type LoadEmoji } from "./emoji.ts";
import { PdfExportError } from "./errors.ts";
import { createFontSet, type PdfFonts } from "./fonts/faces.ts";
import { decodeImage, fromDataUrl, maxJpegPixels, maxPixels, maxPngExpansion, readImageHeader, type ImageBytes, type PdfImage } from "./image.ts";
import { layoutBlocks, type Fragment, type ImageSkipReason, type PlacedImageSource } from "./layout/blocks.ts";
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
  /** Pending suggestions, on text and on blocks: "original" (the default) writes the document as if all were rejected, "accepted" as if all were accepted. */
  readonly suggestions?: "original" | "accepted";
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
   * PNG and JPEG are drawn; anything else becomes a placeholder (see `onImageSkipped`).
   */
  readonly loadImage?: (src: string) => ImageBytes | null | Promise<ImageBytes | null>;
  /**
   * Returns a picture (PNG or JPEG) of an emoji, which is copied and searched as the emoji it is. Square ones fit best; they
   * are drawn a little higher than the text. The default, `drawEmoji`, uses the device's own emoji font in a browser or
   * worker. Elsewhere pass one that reads your own pictures, or an emoji font with outlines as `fonts.fallback`. For an
   * emoji it returns null for, the fonts are tried; without a glyph they draw "?" or a box. So are those past `maxEmoji`
   * or `emojiTimeoutMs`.
   */
  readonly loadEmoji?: LoadEmoji;
  /**
   * Loads the data of a chart that keeps it in an uploaded file, such as `fetchChartData` from `@molat/charts`. By
   * default nothing is fetched, and such a chart is written as its title; so is one whose file fails to load, or past
   * `MAX_CHART_FILES`, `MAX_CHART_FILES_LENGTH` or `CHART_FILES_TIMEOUT_MS`.
   */
  readonly loadChartFile?: LoadChartFile;
  /**
   * Called once for each image `src` drawn as a placeholder box (with its alt text, tagged as a Figure) instead of
   * the image: unsafe or missing source, not loaded, not PNG or JPEG, a PNG over `maxPixels`, past the export's
   * work budget (`maxImageWork`) or image count (`maxImages`), or data that turned out unreadable while writing.
   */
  readonly onImageSkipped?: (image: SkippedImage) => void;
  /**
   * Called once, before the file is returned, when no font has some of the characters drawn: each of them once, in the
   * order they were drawn. The file shows "?" or a box for them. Not called when every character is there.
   */
  readonly onCharactersMissing?: (characters: readonly string[]) => void;
}

export { PdfExportError };

/** Blocks nested deeper than this are refused; layout recurses once per level. */
export const maxBlockDepth = 100;
/**
 * The most a document may hold, counted in characters of text, with each block and each line break counted as
 * `lineCost` characters since each costs layout about a line: about 1,000 full pages, or 100,000 lines.
 */
export const maxTextLength = 2_000_000;
/** What one block or one line break counts toward `maxTextLength`. */
export const lineCost = 20;

/** Writes a Molat document as a PDF file. Runs in Node, Bun, browsers and workers. */
export async function exportPdf(input: Doc, options: PdfExportOptions = {}): Promise<Uint8Array> {
  // Too deep to settle its suggestions is too deep to draw.
  checkExportSize(input);
  // A chart that follows a table is drawn with the table's data as it is now, so the size is checked with that data in.
  const doc = withContentsWritten(resolveChartSources(withSuggestionsResolved(input, options.suggestions ?? "original"), { maxCharacters: maxTextLength }));
  checkExportSize(doc);
  const page = pageSizeOf(options.pageSize);
  const margins = marginsOf(options.margins, page);
  const fontSize = options.fontSize ?? 11;
  if (!(fontSize >= 4 && fontSize <= 72)) throw new RangeError(`fontSize must be between 4 and 72 points, got ${options.fontSize}`);
  const fonts = createFontSet(options.fonts);
  const alts = imageAlts(doc.blocks);
  const reportSkipped = (src: string, reason: ImageSkipReason) => options.onImageSkipped?.({ src, alt: alts.get(src), reason });
  const { sources, decoders, embedded } = await loadImages(doc.blocks, options.loadImage ?? fromDataUrl, reportSkipped);
  const chartFiles = await loadChartFiles(doc.blocks, options.loadChartFile);
  await loadEmojiPictures(fonts, doc, chartFiles, [options.header, options.footer], options.loadEmoji);

  const column = { x: margins.left, width: page.width - margins.left - margins.right, height: page.height - margins.top - margins.bottom };
  const { fragments, root } = layoutBlocks(doc.blocks, { fonts, images: sources, chartFiles, ...column, fontSize });
  const pages = paginate(fragments, column.height);

  const pageItems: PageItem[][] = pages.map((placed, index) => {
    const items: PageItem[] = placed.map((item) => ({ ...item, top: margins.top + item.top }));
    const fill = (template: string) => template.replace(/\{page\}/g, String(index + 1)).replace(/\{pages\}/g, String(pages.length));
    if (options.header) items.push(pageText(fill(options.header), margins.top / 2, column, fontSize, fonts));
    if (options.footer) items.push(pageText(fill(options.footer), page.height - margins.bottom / 2, column, fontSize, fonts));
    return items;
  });

  const bytes = await writeDocument({
    ...page,
    pages: pageItems,
    root,
    faces: fonts.faces,
    images: decoders,
    onImageUnreadable: (index) => reportSkipped(embedded[index]!, "unreadable"),
    metadata: {
      title: options.title ?? firstHeadingText(doc.blocks),
      author: options.author,
      subject: options.subject,
      keywords: options.keywords,
      lang: options.lang ?? "en",
      creationDate: options.creationDate,
    },
  });
  if (fonts.missing.size > 0) options.onCharactersMissing?.([...fonts.missing]);
  return bytes;
}

export function pageSizeOf(size: PdfExportOptions["pageSize"]): { width: number; height: number } {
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

export function marginsOf(margins: PdfExportOptions["margins"], page: { width: number; height: number }): PdfMargins {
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
export function pageText(text: string, middle: number, column: { x: number; width: number }, fontSize: number, fonts: ReturnType<typeof createFontSet>): PageItem {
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

/**
 * Throws `PdfExportError` (`too_deep` or `too_large`) for a document larger than the PDF exports take
 * (`maxBlockDepth`, `maxTextLength`). Other exports of untrusted documents can apply the same caps.
 * Walks the tree with an explicit stack, so a hostile document can't overflow the call stack before it is refused.
 */
export function checkExportSize(doc: Doc): void {
  const stack: { blocks: readonly Block[]; depth: number }[] = [{ blocks: doc.blocks, depth: 1 }];
  let length = 0;
  while (stack.length > 0) {
    const { blocks, depth } = stack.pop()!;
    if (depth > maxBlockDepth) {
      throw new PdfExportError("too_deep", `Blocks are nested more than ${maxBlockDepth} levels deep`, "Flatten the nesting before exporting.");
    }
    for (const block of blocks) {
      length += lineCost;
      // An image's alt text is drawn in its placeholder and written as its /Alt.
      if (block.type === "image" && typeof block.attrs?.alt === "string") length += block.attrs.alt.length;
      if ((block.type === "image" || isMediaType(block.type)) && typeof block.attrs?.caption === "string") length += block.attrs.caption.length;
      // A chart's data is read and drawn, so its CSV counts like text.
      if (block.type === "chart" && typeof block.attrs?.csv === "string") length += block.attrs.csv.length;
      for (const inline of block.content ?? []) {
        // Atoms count by the label they draw, so a mention can't carry unbounded text past this check.
        const text = inlineText(inline);
        length += text.length;
        // Hard breaks and newlines in code each start a line.
        for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) length += lineCost;
      }
      if (block.children) stack.push({ blocks: block.children, depth: depth + 1 });
    }
    if (length > maxTextLength) {
      throw new PdfExportError("too_large", `The document is larger than ${maxTextLength} characters, counting each block and line break as ${lineCost}`, "Export it in parts.");
    }
  }
}

/** The first alt text given for each image src, for reports. */
export function imageAlts(blocks: readonly Block[]): Map<string, string> {
  const alts = new Map<string, string>();
  const stack: Block[] = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    const { src, alt } = block.attrs ?? {};
    if (block.type === "image" && typeof alt === "string" && alt.trim()) {
      const key = typeof src === "string" ? src : "";
      if (!alts.has(key)) alts.set(key, alt.trim());
    }
    if (block.children) for (let k = block.children.length - 1; k >= 0; k--) stack.push(block.children[k]!);
  }
  return alts;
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

/** Image file bytes one export loads, in total; past it the export fails with `too_large`. */
export const maxImageBytes = 128 * 1024 * 1024;
/**
 * Work one export spends on images, in the units of `imageWork`. CI runners differ in speed by more than 2x: the
 * slowest format has read from 5.0 to 15.6 ns a unit there (#213, #218), the worst being 9.4 seconds at this budget.
 * So perf.test.ts times every format against a reference workload in the same rounds, takes the median over rounds of
 * the ratio within each round, and scales the slowest format's ratio to the reference's speed on the slowest runner
 * on record. That speed, 56 ns a byte, is derived, not measured: no reference ran on that runner, so it is 15.6 ns a
 * unit (#213) divided by 0.28, the highest ratio read on CI under the earlier fastest-of-rounds method (#218 read
 * 0.28, 0.27, 0.22 and 0.24). With these two constants the check fails at a ratio of 0.298
 * (10 s ÷ (600 million × 56 ns)). The per-round median read 0.220, 0.182 and 0.223 on CI (#218, three runs) and
 * 0.182 to 0.192 locally, so the worst reading has 25% headroom under it. That headroom guards against flaky runs,
 * not the 10 s bound itself: the per-round median reads lower than the fastest-of-rounds ratio 56 ns was fitted to.
 * Fitted the same way as the check (15.6 ÷ 0.22, about 71 ns), the worst median gives 600 million × 0.223 × 71 ns,
 * about 9.5 s on the slowest runner on record: under 10 s, with about 5% to spare. Re-fit both if the method changes.
 * Any one PNG `maxPixels` allows fits in it (4096 × 4096 16-bit RGBA Adam7 is about 570 million units), except a strip
 * one pixel wide (604 million at most). It fits two 4000 × 3000 RGBA photos (264 million units each) or eight opaque
 * RGB ones (about 70 million). PNGs past it are drawn as placeholders and reported with `over_budget`. JPEGs are
 * copied as they are, so they cost nothing here.
 */
export const maxImageWork = 600_000_000;
/** Images embedded in one export, PNG and JPEG together; the rest are placeholders reported with `over_budget`. */
export const maxImages = 2000;

/** An image block drawn as a placeholder, as `onImageSkipped` reports it. */
export interface SkippedImage {
  readonly src: string;
  readonly alt: string | undefined;
  readonly reason: ImageSkipReason;
}

export interface LoadedImages {
  /** What layout needs for each `src`: an embedded image's size and index, or why it is skipped. */
  readonly sources: Map<string, PlacedImageSource>;
  /** Decoders for the embedded images, in index order; each runs once, while the file is written. */
  readonly decoders: (() => Promise<PdfImage | null>)[];
  /** The `src` of each embedded image, by index. */
  readonly embedded: string[];
}

/**
 * Loads every image's bytes, but reads only headers: layout needs sizes, and images are decoded one at a time as
 * they are written. Images that can't be drawn become placeholders and are reported, never left out.
 */
export async function loadImages(
  blocks: readonly Block[],
  loadImage: NonNullable<PdfExportOptions["loadImage"]>,
  report: (src: string, reason: ImageSkipReason) => void,
): Promise<LoadedImages> {
  // Every image src, depth first in document order, with an explicit stack.
  const order = new Set<string>();
  const stack: Block[] = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.type === "image") order.add(typeof block.attrs?.src === "string" ? block.attrs.src : "");
    if (block.children) for (let k = block.children.length - 1; k >= 0; k--) stack.push(block.children[k]!);
  }
  const sources = new Map<string, PlacedImageSource>();
  const skip = (src: string, reason: ImageSkipReason, size?: { width: number; height: number }) => {
    sources.set(src, { kind: "skipped", reason, ...size });
    report(src, reason);
  };
  const safe = [...order].filter((src) => {
    const isSafe = src !== "" && isSafeImageUrl(src);
    if (!isSafe) skip(src, "unsafe_url");
    return isSafe;
  });

  let loadedBytes = 0;
  const loaded = await mapWithLimit(safe, imageLoadConcurrency, async (src) => {
    let image: ImageBytes | null;
    try {
      image = await loadImage(src);
    } catch {
      image = null;
    }
    loadedBytes += image?.bytes.length ?? 0;
    if (loadedBytes > maxImageBytes) {
      throw new PdfExportError("too_large", `The document's images are larger than ${maxImageBytes} bytes in total`, "Use fewer or smaller images.");
    }
    return image;
  });

  const decoders: LoadedImages["decoders"] = [];
  const embedded: string[] = [];
  let work = 0;
  for (const [index, src] of safe.entries()) {
    const bytes = loaded[index]?.bytes;
    if (!bytes) {
      skip(src, "not_loaded");
      continue;
    }
    const header = readImageHeader(bytes);
    if (!header) {
      skip(src, "unsupported");
      continue;
    }
    const size = { width: header.width, height: header.height };
    const pixels = header.width * header.height;
    // Too large: more pixels than we decode (PNG) or than a reader should be asked to (JPEG), or a PNG whose data
    // expands more than real images do, which only near-uniform filler reaches.
    if (header.kind === "png" ? pixels > maxPixels || header.inflatedBytes > maxPngExpansion * bytes.length : pixels > maxJpegPixels) {
      skip(src, "too_large", size);
      continue;
    }
    if (decoders.length >= maxImages || work + header.work > maxImageWork) {
      skip(src, "over_budget", size);
      continue;
    }
    work += header.work;
    sources.set(src, { kind: "embedded", index: decoders.length, ...size });
    decoders.push(() => decodeImage(bytes));
    embedded.push(src);
  }
  return { sources, decoders, embedded };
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
