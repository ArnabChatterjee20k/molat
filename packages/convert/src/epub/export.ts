// Molat Doc → .epub (EPUB 3.3): one XHTML page for each chapter, a table of contents and the images, zipped.
import { type LoadChartFile, loadChartFiles, type LoadedChartFiles, resolveChartSources } from "@molat/charts";
import { zipSync, strToU8, type Zippable } from "fflate";
import type { Block, BlockDefinition, BlockId, Doc, Inline, Mark } from "@molat/engine";
import { DrawnMath, texOf } from "@molat/engine/math";
import { calloutTone, calloutTones, imageAlign, imageCaption, isTextRun, tableGrid, textFormOf, withSuggestionsResolved, type GridCell, type TableGrid, withContentsWritten } from "@molat/engine";
import { chartForDocx, chartTitle, maxCharts } from "../docx/chart.ts";
import { highlightNames } from "../docx/conventions.ts";
import { extensionOf, fromDataUrl, imageLoadConcurrency, imageSourcesOf, mapWithLimit, type ImageBytes } from "../image.ts";
import { checkExportSize } from "../export-size.ts";
import { withCaptionParagraphs } from "../captions.ts";
import { withNestingCapped } from "../nesting.ts";
import { isExportableHref } from "../url.ts";
import { headingLevel, inlineText, isHardBreak } from "../writing.ts";
import { escapeText } from "../xml.ts";
import { bookImage } from "./image.ts";
import {
  containerXml,
  element,
  epubMime,
  navXml,
  packageFolder,
  packagePath,
  packageXml,
  pageXml,
  styleName,
  styleSheet,
  navName,
  type BookDetails,
  type ManifestItem,
  type NavEntry,
} from "./parts.ts";

export interface EpubExportOptions {
  /** The book's title. Default: the text of the document's first heading, or "Untitled". */
  readonly title?: string;
  readonly author?: string;
  /**
   * The language of the text as a BCP 47 tag, e.g. "pt-BR": readers hyphenate and read aloud by it. Default "en", also
   * when the tag isn't well formed. A book must name one, and stores and readers refuse the tag for "unknown".
   */
  readonly language?: string;
  /**
   * What makes this the same book in a reader's library when it is exported again, e.g. a URL or an ISBN. Default: made
   * from the book's contents, so a changed document is a new book.
   */
  readonly identifier?: string;
  /** When the book was last changed. Default: now. */
  readonly modified?: Date;
  /** Headings at this level or above (1 to 6, default 1) start a chapter, which starts on a new page. */
  readonly headingLevel?: number;
  /** Pending suggestions, on text and on blocks: "original" (the default) writes the document as if all were rejected, "accepted" as if all were accepted. */
  readonly suggestions?: "original" | "accepted";
  /**
   * Returns the bytes of an image block's `src`. The default reads `data:` URLs only. A book can't show an image from the
   * web, so one that is not loaded, or whose format readers need not support, is written as a link to it (http and https
   * only) with its alternative text. Sources that fail `isSafeImageUrl` are never loaded or linked, except `data:` ones.
   */
  readonly loadImage?: (src: string) => ImageBytes | null | Promise<ImageBytes | null>;
  /**
   * Loads the data of a chart that keeps it in an uploaded file, such as `fetchChartData` from `@molat/charts`. By
   * default nothing is fetched, and such a chart is written as its title; so is one whose file fails to load, or past
   * `MAX_CHART_FILES`, `MAX_CHART_FILES_LENGTH` or `CHART_FILES_TIMEOUT_MS`.
   */
  readonly loadChartFile?: LoadChartFile;
  /** Custom blocks (from `defineBlock`): each is written as a paragraph of its `toInlines`, e.g. an embed as a link. */
  readonly blocks?: readonly BlockDefinition[];
}

interface Chapter {
  readonly name: string;
  readonly blocks: Block[];
}

/** The page and element id of each block that something in the book links to. */
type Anchors = ReadonlyMap<BlockId, { readonly page: string; readonly id: string }>;

interface ExportContext {
  /** The files in `EPUB/` for images and charts, by name. */
  readonly media: Map<string, Uint8Array>;
  readonly mediaItems: ManifestItem[];
  /** The file each image source was written to. */
  readonly images: Map<string, string>;
  readonly customBlocks: ReadonlyMap<string, BlockDefinition>;
  readonly anchors: Anchors;
  /** The element ids written so far: a document made in code may use a block id twice. */
  readonly writtenIds: Set<string>;
  readonly drawnMath: DrawnMath;
  chartCount: number;
  /** The data of charts that keep it in a file. */
  readonly chartFiles: LoadedChartFiles;
}

/** Headings below this level are left out of the table of contents. */
const maxNavLevel = 3;

/** Writes a Molat document as an .epub file, an e-book for Apple Books, Kobo, Kindle (through Send to Kindle) and others. */
export async function exportEpub(input: Doc, options: EpubExportOptions = {}): Promise<Uint8Array> {
  checkExportSize(input.blocks);
  // A chart that follows a table is written with the table's data as it is now.
  const doc = withContentsWritten(resolveChartSources(withSuggestionsResolved(input, options.suggestions ?? "original")));
  const blocks = withCaptionParagraphs(withNestingCapped(doc.blocks), undefined, "media");
  const chapters = chaptersOf(blocks, headingLevelOption(options.headingLevel));
  const images = await loadImages(blocks, options.loadImage ?? fromDataUrl);
  const chartFiles = await loadChartFiles(blocks, options.loadChartFile);
  const customBlocks = new Map((options.blocks ?? []).map((block) => [block.type, block]));
  const title = visibleText(options.title ?? "") || firstHeadingText(blocks) || "Untitled";
  const language = languageTag(options.language);
  const writePages = (anchors: Anchors) => {
    const ctx: ExportContext = { media: new Map(), mediaItems: [], images: new Map(), customBlocks, anchors, writtenIds: new Set(), drawnMath: new DrawnMath(), chartCount: 0, chartFiles };
    for (const [src, { bytes, mime }] of images) ctx.images.set(src, addMedia(ctx, bytes, mime));
    const pages = chapters.map((chapter): [name: string, xhtml: string] => {
      const first = chapter.blocks[0];
      const heading = first?.type === "heading" ? visibleText(plainText(first)) : "";
      return [chapter.name, pageXml(heading || title, language, blocksXml(chapter.blocks, ctx))];
    });
    return { ctx, pages };
  };
  const anchors = anchorsOf(chapters);
  let { ctx, pages } = writePages(anchors);
  if (ctx.writtenIds.size < anchors.size) {
    // A link to a block that isn't written (a cell outside its table's grid, an image left out) is written as text.
    const { writtenIds } = ctx;
    ({ ctx, pages } = writePages(new Map([...anchors].filter(([, { id }]) => writtenIds.has(id)))));
  }
  const book: BookDetails = {
    title,
    language,
    author: visibleText(options.author ?? "") || undefined,
    identifier: visibleText(options.identifier ?? "") || contentIdentifier([title, ...pages.map(([, xhtml]) => xhtml)]),
    modified: utcSeconds(options.modified),
  };

  // Fixed timestamps: the same document, options and `modified` give the same bytes.
  const mtime = new Date(1980, 0, 1);
  const text = (content: string): Zippable[string] => [strToU8(content), { mtime }];
  // `mimetype` comes first and uncompressed, so a program can tell the file is a book from its first bytes.
  const files: Zippable = { mimetype: [strToU8(epubMime), { level: 0, mtime }] };
  files["META-INF/container.xml"] = text(containerXml());
  files[packagePath] = text(packageXml(book, chapters.map(({ name }, index) => ({ id: `chapter-${index + 1}`, href: name, mediaType: "application/xhtml+xml", hasMath: pages[index]![1].includes("<math ") })), ctx.mediaItems));
  files[packageFolder + navName] = text(navXml(book, navEntries(chapters, anchors, title)));
  files[packageFolder + styleName] = text(styleSheet);
  for (const [name, xhtml] of pages) files[packageFolder + name] = text(xhtml);
  for (const [name, bytes] of ctx.media) files[packageFolder + name] = [bytes, { level: name.endsWith(".svg") ? 6 : 0, mtime }];
  return zipSync(files);
}

function headingLevelOption(level: number | undefined): number {
  return Number.isInteger(level) && level! >= 1 && level! <= 6 ? level! : 1;
}

function languageTag(tag: string | undefined): string {
  try {
    return Intl.getCanonicalLocales(tag ?? "en")[0] ?? "en";
  } catch {
    return "en";
  }
}

function utcSeconds(date: Date | undefined): string {
  const time = date && Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 0 && date.getUTCFullYear() <= 9999 ? date : new Date();
  return `${time.toISOString().slice(0, 19)}Z`;
}

/** A `urn:uuid:` for the texts: the same texts give the same one. It tells books apart and protects nothing. */
function contentIdentifier(texts: readonly string[]): string {
  const hash = [0x811c9dc5, 0x1b873593, 0xcc9e2d51, 0x85ebca6b];
  for (const text of texts) {
    for (let i = 0; i <= text.length; i++) {
      // One step past the end, so ["ab", "c"] and ["a", "bc"] differ.
      const code = i < text.length ? text.charCodeAt(i) : 0x10000;
      for (let k = 0; k < 4; k++) hash[k] = Math.imul(hash[k]! ^ code, 0x01000193 + 2 * k * 0x9e37) + (hash[(k + 1) % 4]! >>> 13);
    }
  }
  const hex = hash.map((part) => (part >>> 0).toString(16).padStart(8, "0")).join("");
  // Version 8 is for UUIDs made in a way of one's own.
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

/** Text on one line with nothing XML can't hold; "" when nothing is left to see. */
function visibleText(text: string): string {
  return escapeText(text).trim() === "" ? "" : text.replace(/\s+/g, " ").trim();
}

function plainText(block: Block): string {
  return (block.content ?? []).map((inline) => (isHardBreak(inline) ? " " : inlineText(inline))).join("");
}

function firstHeadingText(blocks: readonly Block[]): string {
  for (const block of blocks) {
    const text = block.type === "heading" ? visibleText(plainText(block)) : "";
    if (text) return text;
  }
  return "";
}

// ---- Chapters and links between them ----

/** The top-level blocks split at the headings that start a chapter; what comes before the first one is a chapter too. */
function chaptersOf(blocks: readonly Block[], splitLevel: number): Chapter[] {
  const chapters: Chapter[] = [];
  for (const block of blocks) {
    if (chapters.length === 0 || (block.type === "heading" && headingLevel(block) <= splitLevel)) {
      chapters.push({ name: `chapter-${chapters.length + 1}.xhtml`, blocks: [] });
    }
    chapters.at(-1)!.blocks.push(block);
  }
  return chapters.length > 0 ? chapters : [{ name: "chapter-1.xhtml", blocks: [{ id: "", type: "paragraph", content: [] }] }];
}

/** An anchor for each block a `#block-id` link names, and for each heading in the table of contents. */
function anchorsOf(chapters: readonly Chapter[]): Anchors {
  const linked = new Set<string>();
  const visit = (blocks: readonly Block[], see: (block: Block) => void) => {
    for (const block of blocks) {
      see(block);
      if (block.children) visit(block.children, see);
    }
  };
  for (const { blocks } of chapters) {
    visit(blocks, (block) => {
      for (const inline of block.content ?? []) {
        for (const mark of inline.marks ?? []) {
          const target = mark.type === "link" ? fragmentOf(mark.attrs?.href) : null;
          if (target !== null) linked.add(target);
        }
      }
      if (isNavHeading(block)) linked.add(block.id);
    });
  }
  const anchors = new Map<BlockId, { page: string; id: string }>();
  for (const { name, blocks } of chapters) {
    visit(blocks, (block) => {
      if (linked.has(block.id) && !anchors.has(block.id)) anchors.set(block.id, { page: name, id: `block-${anchors.size + 1}` });
    });
  }
  return anchors;
}

/** The block id in a `#block-id` link, or null for any other link. */
function fragmentOf(href: unknown): string | null {
  if (typeof href !== "string" || !href.startsWith("#") || href.length === 1) return null;
  try {
    return decodeURIComponent(href.slice(1));
  } catch {
    return href.slice(1);
  }
}

const isNavHeading = (block: Block): boolean => block.type === "heading" && headingLevel(block) <= maxNavLevel;

function navEntries(chapters: readonly Chapter[], anchors: Anchors, title: string): NavEntry[] {
  const entries: NavEntry[] = [];
  // The headings the next one could sit under, outermost first.
  const open: { level: number; children: NavEntry[] }[] = [{ level: 0, children: entries }];
  for (const { blocks } of chapters) {
    for (const block of blocks) {
      const label = isNavHeading(block) ? visibleText(plainText(block)) : "";
      const anchor = anchors.get(block.id);
      if (!label || !anchor) continue;
      const level = headingLevel(block);
      while (open.at(-1)!.level >= level) open.pop();
      const entry: NavEntry = { label, href: `${anchor.page}#${anchor.id}`, children: [] };
      open.at(-1)!.children.push(entry);
      open.push({ level, children: entry.children });
    }
  }
  // A table of contents may not be empty.
  return entries.length > 0 ? entries : [{ label: title, href: chapters[0]!.name, children: [] }];
}

// ---- Images ----

/** The images a book can hold, by source, in document order. */
async function loadImages(blocks: readonly Block[], loadImage: (src: string) => ImageBytes | null | Promise<ImageBytes | null>): Promise<Map<string, ImageBytes>> {
  const sources = imageSourcesOf(blocks);
  const loaded = await mapWithLimit(sources, imageLoadConcurrency, async (src) => {
    try {
      return await loadImage(src);
    } catch {
      // One image that can't be fetched doesn't cost the whole book.
      return null;
    }
  });
  const images = new Map<string, ImageBytes>();
  sources.forEach((src, index) => {
    const image = loaded[index];
    const kept = image && bookImage(image);
    if (kept) images.set(src, kept);
  });
  return images;
}

/** Adds an image file to the book and returns its name. */
function addMedia(ctx: ExportContext, bytes: Uint8Array, mediaType: string): string {
  const id = `image-${ctx.media.size + 1}`;
  const name = `${id}.${extensionOf(mediaType)}`;
  ctx.media.set(name, bytes);
  ctx.mediaItems.push({ id, href: name, mediaType });
  return name;
}

const cssPixels = (value: unknown): number | undefined => (typeof value === "number" && value >= 1 && value <= 100_000 ? Math.round(value) : undefined);

function imageXml(block: Block, id: string | undefined, ctx: ExportContext): string {
  const { src, alt, width, height } = block.attrs ?? {};
  const altText = typeof alt === "string" ? alt : "";
  const name = typeof src === "string" ? ctx.images.get(src) : undefined;
  const caption = visibleText(imageCaption(block.attrs));
  const align = imageAlign(block.attrs);
  /** What stands for the picture, where the picture was put, with its caption when it has one. */
  const placed = (content: string) => {
    const attrs = { id, style: align && `text-align: ${align}` };
    return caption ? element("figure", attrs, content + element("figcaption", undefined, escapeText(caption))) : element("p", attrs, content);
  };
  if (name) return placed(element("img", { src: name, alt: altText, width: cssPixels(width), height: cssPixels(height) }));
  const label = visibleText(altText);
  const href = typeof src === "string" && /^https?:/i.test(src) ? hrefXml(src, ctx) : undefined;
  if (href) return placed(element("a", { href }, escapeText(label || "Image")));
  // An image that can't be shown or linked still leaves its name, so the reader knows one was here.
  if (label || src) return placed(escapeText(label || "Image"));
  if (caption) return element("p", { id }, escapeText(caption));
  if (id) ctx.writtenIds.delete(id);
  return "";
}

// ---- Blocks ----

/** The element id for a block that something links to, given once. */
function takeIdOf(block: Block, ctx: ExportContext): string | undefined {
  const id = ctx.anchors.get(block.id)?.id;
  if (id === undefined || ctx.writtenIds.has(id)) return undefined;
  ctx.writtenIds.add(id);
  return id;
}

function blocksXml(blocks: readonly Block[], ctx: ExportContext): string {
  return blocks.map((block) => blockXml(block, ctx)).join("");
}

function blockXml(block: Block, ctx: ExportContext, prefix = ""): string {
  const id = takeIdOf(block, ctx);
  switch (block.type) {
    case "heading":
      return textBlockXml(`h${headingLevel(block)}`, block.content ?? [], id, ctx, prefix);
    case "code_block": {
      const { language } = block.attrs ?? {};
      const code = plainCode(block.content ?? []);
      const isWord = typeof language === "string" && /^[^\s]+$/.test(language);
      // XHTML keeps a newline right after <pre>, unlike HTML.
      return element("pre", { id }, element("code", { class: isWord ? `language-${language}` : undefined }, escapeText(code)));
    }
    case "math_block":
      return element("div", { id }, mathXml(texOf(block.attrs), true, ctx));
    case "horizontal_rule":
      return element("hr", { id });
    case "image":
      return imageXml(block, id, ctx);
    case "chart":
      return chartXml(block, id, ctx);
    case "table":
      return tableXml(block, id, ctx);
    case "blockquote":
      return element("blockquote", { id }, blocksXml(block.children ?? [], ctx));
    case "callout": {
      const tone = calloutTone(block.attrs);
      return element("div", { id, class: `callout ${tone}`, role: "note" }, element("p", undefined, element("strong", undefined, calloutTones[tone])) + blocksXml(block.children ?? [], ctx));
    }
    case "bullet_list":
    case "ordered_list":
    case "task_list":
      return listXml(block, id, ctx);
    default: {
      const definition = ctx.customBlocks.get(block.type);
      const content = (definition ? textFormOf(definition, block) : null) ?? block.content;
      if (content) return textBlockXml("p", content, id, ctx, prefix);
      // Unknown types keep their children's text.
      const inner = blocksXml(block.children ?? [], ctx);
      return id ? element("div", { id }, inner) : inner;
    }
  }
}

function textBlockXml(tag: string, content: readonly Inline[], id: string | undefined, ctx: ExportContext, prefix = ""): string {
  // An empty paragraph has no height; people use them for space.
  return element(tag, { id }, prefix + inlinesXml(content, ctx) || element("br"));
}

function plainCode(content: readonly Inline[]): string {
  return content.map((inline) => (isTextRun(inline) ? inline.text : inline.type === "hard_break" ? "\n" : "")).join("");
}

function listXml(list: Block, id: string | undefined, ctx: ExportContext): string {
  const isTasks = list.type === "task_list";
  let items = "";
  for (const item of list.children ?? []) {
    // A block of another type in a list (only an unknown type can be there) is written as an item holding it.
    const isItem = item.type === "list_item" || item.type === "task_item";
    const children = isItem ? (item.children ?? []) : [item];
    let inner: string;
    if (isTasks) {
      const isDone = item.type === "task_item" && item.attrs?.checked === true;
      // A glyph, not a checkbox: many readers leave form fields out.
      const box = element("span", { role: "img", "aria-label": isDone ? "Done" : "To do" }, isDone ? "☑" : "☐") + " ";
      const [first, ...rest] = children;
      const holdsBox = first?.type === "paragraph" || first?.type === "heading";
      inner = holdsBox ? blockXml(first, ctx, box) + blocksXml(rest, ctx) : element("p", undefined, box) + blocksXml(children, ctx);
    } else {
      inner = blocksXml(children, ctx);
    }
    items += element("li", { id: isItem ? takeIdOf(item, ctx) : undefined }, inner);
  }
  // An empty list isn't allowed, so it gets an empty item.
  if (list.type !== "ordered_list") return element("ul", { id, class: isTasks ? "tasks" : undefined }, items || element("li"));
  const start = list.attrs?.start;
  return element("ol", { id, start: Number.isSafeInteger(start) && start !== 1 ? (start as number) : undefined }, items || element("li"));
}

// ---- Tables and charts ----

function tableXml(table: Block, id: string | undefined, ctx: ExportContext): string {
  const result = tableGrid(table);
  if (!result.ok || result.value.columnCount === 0 || result.value.rows.length === 0) {
    // A table too large to read as a grid keeps its text, cell by cell.
    const inner = (table.children ?? []).map((child) => (child.type === "table_row" ? (child.children ?? []).map((cell) => blocksXml(cell.children ?? [], ctx)).join("") : blockXml(child, ctx))).join("");
    return id ? element("div", { id }, inner) : inner;
  }
  const grid = result.value;
  const rows = grid.rows.map((row, index) => element("tr", { id: takeIdOf(row, ctx) }, rowCellsXml(grid, index, ctx)));
  const headCount = headRowCount(grid);
  const caption = grid.caption ? element("caption", { id: takeIdOf(grid.caption, ctx) }, inlinesXml(grid.caption.content ?? [], ctx)) : "";
  const head = headCount > 0 ? element("thead", undefined, rows.slice(0, headCount).join("")) : "";
  const body = headCount < rows.length ? element("tbody", undefined, rows.slice(headCount).join("")) : "";
  return element("table", { id }, caption + columnsXml(grid) + head + body);
}

/**
 * The header rows at the top that can be a `<thead>`: none when a cell of theirs reaches into the rows after them, as a
 * cell can't cross the end of a `<thead>`.
 */
function headRowCount(grid: TableGrid): number {
  let count = 0;
  while (count < grid.rows.length && grid.rows[count]!.attrs?.header === true) count++;
  return grid.cells.some((cell) => cell.row < count && cell.row + cell.rowspan > count) ? 0 : count;
}

/** Column widths as shares of the table, when every column has one: a page may be narrower than the pixels ask for. */
function columnsXml(grid: TableGrid): string {
  const widths = grid.columns.map((column) => column.attrs?.width);
  const isSized = widths.length === grid.columnCount && widths.every((width): width is number => typeof width === "number" && width > 0 && width < 1e6);
  if (!isSized) return "";
  const total = widths.reduce((sum, width) => sum + width, 0);
  return element("colgroup", undefined, widths.map((width) => element("col", { style: `width: ${Math.round((width / total) * 1000) / 10}%` })).join(""));
}

function rowCellsXml(grid: TableGrid, rowIndex: number, ctx: ExportContext): string {
  const isHeaderRow = grid.rows[rowIndex]!.attrs?.header === true;
  let cells = "";
  for (let column = 0; column < grid.columnCount; ) {
    const cell = grid.cellAt(rowIndex, column);
    if (cell === null) {
      cells += element("td");
      column++;
      continue;
    }
    if (cell.row === rowIndex) cells += cellXml(grid, cell, isHeaderRow, ctx);
    column = cell.column + cell.colspan;
  }
  return cells;
}

function cellXml(grid: TableGrid, cell: GridCell, isHeaderRow: boolean, ctx: ExportContext): string {
  const column = grid.columns[cell.column]?.attrs;
  const isHeaderColumn = column?.header === true;
  const isHeader = isHeaderRow || isHeaderColumn || cell.block.type === "table_header";
  const align = column?.align;
  return element(
    isHeader ? "th" : "td",
    {
      id: takeIdOf(cell.block, ctx),
      colspan: cell.colspan > 1 ? cell.colspan : undefined,
      rowspan: cell.rowspan > 1 ? cell.rowspan : undefined,
      scope: isHeaderRow ? (cell.colspan > 1 ? "colgroup" : "col") : isHeaderColumn ? (cell.rowspan > 1 ? "rowgroup" : "row") : undefined,
      style: align === "left" || align === "center" || align === "right" ? `text-align: ${align}` : undefined,
    },
    blocksXml(cell.block.children ?? [], ctx),
  );
}

/** A chart as its picture, then its data as a table. One that can't be drawn, or past `maxCharts`, is written as its title. */
function chartXml(block: Block, id: string | undefined, ctx: ExportContext): string {
  const chart = ctx.chartCount < maxCharts ? chartForDocx(block, ctx.chartFiles) : null;
  if (!chart) return element("p", { id }, escapeText(chartTitle(block)));
  ctx.chartCount++;
  const name = addMedia(ctx, strToU8(chart.svg), "image/svg+xml");
  const picture = element("figure", { id }, element("img", { src: name, alt: chart.alt, width: Math.round(chart.width), height: Math.round(chart.height) }));
  const omitted = chart.omittedRows > 0 ? element("p", undefined, `and ${chart.omittedRows} more ${chart.omittedRows === 1 ? "row" : "rows"}`) : "";
  return picture + (chart.table ? tableXml(chart.table, undefined, ctx) : "") + omitted;
}

// ---- Inline content ----

/**
 * The address a link in the book goes to: a page of the book for `#block-id`, or a web, mail or phone address. Undefined
 * for a link the book can't follow (a missing block, an address relative to the page the document was on), whose text is
 * kept without it.
 */
function hrefXml(href: unknown, ctx: ExportContext): string | undefined {
  if (typeof href !== "string") return undefined;
  const fragment = fragmentOf(href);
  if (fragment !== null) {
    const anchor = ctx.anchors.get(fragment);
    return anchor && `${anchor.page}#${anchor.id}`;
  }
  if (!isExportableHref(href)) return undefined;
  try {
    return strictUrl(new URL(href).href);
  } catch {
    return undefined;
  }
}

/** The URL with the characters percent-encoded that URL parsers let through but RFC 3986, which readers may check by, does not. */
function strictUrl(url: string): string {
  const origin = /^https?:\/\/[^/?#]*/.exec(url)?.[0] ?? "";
  const rest = url.slice(origin.length);
  const hashAt = rest.indexOf("#");
  return (
    origin +
    rest.replace(/%(?![0-9a-f]{2})|[^a-z0-9\-._~:/?@!$&'()*+,;=%]/gi, (char, at: number) => (char === "#" && at === hashAt ? char : encodeURIComponent(char)))
  );
}

function inlinesXml(content: readonly Inline[], ctx: ExportContext): string {
  const hrefs = content.map((inline) => hrefXml(inline.marks?.find((mark) => mark.type === "link")?.attrs?.href, ctx));
  let xml = "";
  for (let index = 0; index < content.length; ) {
    const href = hrefs[index];
    let runs = "";
    while (index < content.length && hrefs[index] === href) runs += inlineXml(content[index++]!, ctx);
    xml += href === undefined || runs === "" ? runs : element("a", { href }, runs);
  }
  return xml;
}

/** The element for each mark, outermost first. */
const markTags: readonly (readonly [mark: string, tag: string])[] = [
  ["highlight", "mark"],
  ["bold", "strong"],
  ["italic", "em"],
  ["underline", "u"],
  ["strike", "s"],
  ["superscript", "sup"],
  ["subscript", "sub"],
  ["code", "code"],
];

/** A formula as MathML, which e-book readers draw; its TeX as code when it can't be read. */
function mathXml(tex: string, isBlock: boolean, ctx: ExportContext): string {
  return ctx.drawnMath.markup(tex, isBlock) ?? (tex === "" ? "" : element("code", undefined, escapeText(tex)));
}

function inlineXml(inline: Inline, ctx: ExportContext): string {
  const marks = new Map((inline.marks ?? []).map((mark): [string, Mark] => [mark.type, mark]));
  if (isHardBreak(inline)) return element("br");
  let xml = !isTextRun(inline) && inline.type === "math" ? mathXml(texOf(inline.attrs), false, ctx) : escapeText(inlineText(inline)).replace(/\r\n|\r|\n/g, element("br"));
  if (!xml) return "";
  for (let index = markTags.length - 1; index >= 0; index--) {
    const [type, tag] = markTags[index]!;
    const mark = marks.get(type);
    if (mark) xml = element(tag, tag === "mark" ? { style: highlightStyle(mark.attrs?.color) } : undefined, xml);
  }
  return xml;
}

/** A highlight's color as CSS; undefined for one we don't know, which the style sheet draws yellow. */
function highlightStyle(color: unknown): string | undefined {
  if (typeof color !== "string") return undefined;
  const hex = /^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color)?.[1];
  if (hex) return `background-color: #${hex.toLowerCase()}`;
  const name = color.toLowerCase();
  // Every other name Word uses for a highlight is a CSS color too.
  if (name === "darkyellow") return "background-color: #808000";
  return highlightNames.some((known) => known.toLowerCase() === name) ? `background-color: ${name}` : undefined;
}
