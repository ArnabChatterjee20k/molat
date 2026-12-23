// Molat Doc → .docx (WordprocessingML, ECMA-376 transitional).
import { type LoadChartFile, loadChartFiles, type LoadedChartFiles, resolveChartSources } from "@molat/charts";
import { zipSync, strToU8, type Zippable } from "fflate";
import type { Actor, Block, BlockDefinition, Doc, Inline, Mark, SuggestionsMode } from "@molat/engine";
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK, MAX_BLOCK_DEPTH, isAuthor, isReviewId, isTextRun, tableGrid, textFormOf, withoutFormerPlaces, withSuggestionsResolved, type GridCell, type TableGrid } from "@molat/engine";
import { el, escapeText, xmlDeclaration } from "../xml.ts";
import { canonicalMime, extensionOf, fromDataUrl, pixelSizeOf, type ImageBytes } from "../image.ts";
import { isExportableHref, isExportableImageSrc } from "../url.ts";
import {
  contentTypesXml,
  indentStep,
  listHanging,
  listLevels,
  ns,
  numberingXml,
  relationshipsXml,
  relTypes,
  settingsXml,
  styleIds,
  stylesXml,
  type ListInstance,
  type ListKind,
  type Relationship,
} from "./parts.ts";
import { chartForDocx, chartTitle, maxCharts, svgBlipNamespace, svgBlipUri, whitePixelPng } from "./chart.ts";
import {
  commentsExtendedXml,
  commentsXml,
  paraIdOf,
  peopleXml,
  reviewContentTypes,
  reviewRelTypes,
  wordDate,
  type DocxSuggestion,
  type DocxThread,
  type PeopleWritten,
  type WrittenComment,
} from "./review.ts";
import { withBlockSuggestionsOnText } from "./suggested-blocks.ts";
import { blockquoteTag, chartPictureName, codeBlockTag, highlightNames, defaultHighlight, emuPerPixel, maxImageHeight, maxImageWidth } from "./conventions.ts";

export interface DocxExportOptions {
  /**
   * Returns the bytes of an image block's `src`. The default reads `data:` URLs only.
   * When it returns null, the image is written as a linked picture that points at `src` if `src` is an http(s) URL;
   * any other source it cannot embed is left out. `data:` sources skip `isSafeImageUrl` and are only ever embedded;
   * any other source that fails `isSafeImageUrl` (as written or with character references decoded) or names a
   * network path is never loaded or linked. Images whose format Word cannot hold are left out too.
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
  /**
   * Comment threads, for the `comment` marks in the document: each thread whose id a mark carries is written as a Word
   * comment with its replies (`comments.xml`), around the text from its first to its last mark. A `comment` mark whose
   * thread is not here, or has no comments, is left out. `CommentStore.list()` from `@molat/backend` returns these.
   */
  readonly threads?: readonly DocxThread[];
  /**
   * Pending suggestions, on text and on blocks: "original" (the default) writes the document as if all were rejected,
   * "accepted" as if all were accepted. "markup" writes suggested text as tracked changes, with the text of new and
   * removed blocks. Splits, joins, moves and type changes have none yet (#598): those blocks are written as they are now.
   */
  readonly suggestionsAs?: SuggestionsMode;
  /** When each suggestion was made, written with `suggestionsAs: "markup"` as the date of its tracked changes. `SuggestionDetailsStore.list()` returns these. */
  readonly suggestions?: readonly DocxSuggestion[];
  /**
   * The name Word shows for an author of a comment or a suggestion. Default: the author's id. The actor behind each name
   * is kept in `people.xml`, so import gives the same authors back; when two authors share a name, the first keeps it.
   */
  readonly authorName?: (author: Actor) => string;
}

type ImagePart =
  | { readonly kind: "embedded"; readonly relId: string }
  | { readonly kind: "linked"; readonly relId: string };

interface ExportContext {
  readonly relationships: Relationship[];
  readonly hyperlinkRelIds: Map<string, string>;
  readonly images: Map<string, ImagePart>;
  readonly imagePixelSizes: Map<string, { width: number; height: number } | null>;
  readonly media: Map<string, Uint8Array>;
  readonly mediaExtensions: Map<string, string>;
  readonly lists: ListInstance[];
  readonly customBlocks: ReadonlyMap<string, BlockDefinition>;
  drawingCount: number;
  /** Charts written as pictures so far, and the relationship of the PNG stand-in they share (set by the first). */
  chartCount: number;
  chartStandInRelId: string | undefined;
  /** The data of charts that keep it in a file. */
  readonly chartFiles: LoadedChartFiles;
  readonly review: ReviewWriting;
}

/** Comments and tracked changes being written. */
interface ReviewWriting {
  readonly threads: ReadonlyMap<string, DocxThread>;
  readonly suggestionDates: ReadonlyMap<string, number | null>;
  readonly authorName: (author: Actor) => string;
  readonly people: PeopleWritten;
  readonly comments: WrittenComment[];
  /** The Word comment ids of each thread whose range has started: its first comment's, then each reply's. */
  readonly startedThreads: Map<string, readonly number[]>;
  /** For each started thread, the end marker after its last run so far. */
  readonly lastEndMarker: Map<string, number>;
  endMarkerCount: number;
  /** Ids of comments and tracked changes, one sequence for both. */
  annotationCount: number;
}

/** Placeholder after a run with comment marks; only the last one of a thread becomes its range end. Escaped text never holds "<". */
const endMarker = (index: number) => `<?molat-end ${index}?>`;
const endMarkerPattern = /<\?molat-end (\d+)\?>/g;

/** Where a block sits: how deep in blockquotes, and how far a list item's later blocks are indented. */
interface Placement {
  readonly quoteDepth: number;
  readonly listIndent: number;
}

const topLevel: Placement = { quoteDepth: 0, listIndent: 0 };

/** Writes a Molat document as a .docx file. */
export async function exportDocx(input: Doc, options: DocxExportOptions = {}): Promise<Uint8Array> {
  // A chart that follows a table is written with the table's data as it is now.
  const suggestionsAs = options.suggestionsAs ?? "original";
  const doc = resolveChartSources(suggestionsAs === "markup" ? withoutFormerPlaces(input) : withSuggestionsResolved(input, suggestionsAs));
  const ctx: ExportContext = {
    relationships: [
      { id: "rId1", type: relTypes.styles, target: "styles.xml" },
      { id: "rId2", type: relTypes.numbering, target: "numbering.xml" },
      { id: "rId3", type: relTypes.settings, target: "settings.xml" },
    ],
    hyperlinkRelIds: new Map(),
    images: new Map(),
    imagePixelSizes: new Map(),
    media: new Map(),
    mediaExtensions: new Map(),
    lists: [],
    customBlocks: new Map((options.blocks ?? []).map((block) => [block.type, block])),
    drawingCount: 0,
    chartCount: 0,
    chartStandInRelId: undefined,
    chartFiles: await loadChartFiles(doc.blocks, options.loadChartFile),
    review: {
      threads: threadsById(options.threads ?? []),
      suggestionDates: new Map((options.suggestions ?? []).map((details) => [details.suggestion, details.createdAt])),
      authorName: options.authorName ?? ((author) => author.id),
      people: new Map(),
      comments: [],
      startedThreads: new Map(),
      lastEndMarker: new Map(),
      endMarkerCount: 0,
      annotationCount: 0,
    },
  };
  const capped = withNestingCapped(doc.blocks);
  const blocks = suggestionsAs === "markup" ? withBlockSuggestionsOnText(capped) : capped;
  await loadImages(blocks, ctx, options.loadImage ?? fromDataUrl);
  const parts = writeDocxParts({ ...doc, blocks }, ctx);

  const files: Zippable = {};
  // Fixed timestamps make the same document produce the same bytes.
  const mtime = new Date(1980, 0, 1);
  for (const [path, xml] of Object.entries(parts)) files[path] = [strToU8(xml), { mtime }];
  for (const [path, bytes] of ctx.media) files[path] = [bytes, { level: 0, mtime }];
  return zipSync(files);
}

/** The XML parts of the package, by path. */
function writeDocxParts(doc: Doc, ctx: ExportContext): Record<string, string> {
  let body = withCommentEnds(blocksXml(doc.blocks, topLevel, ctx), ctx.review);
  // A body that ends in a table, even one inside a content control, needs a paragraph after it.
  if (!body || endsInTable(body)) body += el("w:p");
  const sectPr = el(
    "w:sectPr",
    undefined,
    el("w:pgSz", { "w:w": 12240, "w:h": 15840 }) +
      el("w:pgMar", { "w:top": 1440, "w:right": 1440, "w:bottom": 1440, "w:left": 1440, "w:header": 720, "w:footer": 720, "w:gutter": 0 }),
  );
  const document =
    xmlDeclaration +
    el(
      "w:document",
      {
        "xmlns:w": ns.w,
        "xmlns:r": ns.r,
        "xmlns:wp": ns.wp,
        "xmlns:a": ns.a,
        "xmlns:pic": ns.pic,
        "xmlns:w14": ns.w14,
        "xmlns:w15": ns.w15,
        "xmlns:mc": ns.mc,
        "mc:Ignorable": "w14 w15",
      },
      el("w:body", undefined, body + sectPr),
    );
  const reviewParts: Record<string, string> = {};
  const overrides: [string, string][] = [];
  const addPart = (name: string, xml: string, relType: string, contentType: string) => {
    ctx.relationships.push({ id: nextRelId(ctx), type: relType, target: name });
    reviewParts[`word/${name}`] = xml;
    overrides.push([`/word/${name}`, contentType]);
  };
  const { comments, people } = ctx.review;
  if (comments.length > 0) {
    addPart("comments.xml", commentsXml(comments, (line) => textRunXml(line, [])), reviewRelTypes.comments, reviewContentTypes.comments);
    addPart("commentsExtended.xml", commentsExtendedXml(comments), reviewRelTypes.commentsExtended, reviewContentTypes.commentsExtended);
  }
  if (people.size > 0) addPart("people.xml", peopleXml(people), reviewRelTypes.people, reviewContentTypes.people);
  return {
    "[Content_Types].xml": contentTypesXml(ctx.mediaExtensions, overrides),
    "_rels/.rels": relationshipsXml([{ id: "rId1", type: relTypes.officeDocument, target: "word/document.xml" }]),
    "word/document.xml": document,
    "word/_rels/document.xml.rels": relationshipsXml(ctx.relationships),
    "word/styles.xml": stylesXml(),
    "word/numbering.xml": numberingXml(ctx.lists),
    "word/settings.xml": settingsXml(),
    ...reviewParts,
  };
}

function threadsById(threads: readonly DocxThread[]): Map<string, DocxThread> {
  const byId = new Map<string, DocxThread>();
  for (const thread of threads) if (isReviewId(thread.id) && thread.comments.length > 0 && !byId.has(thread.id)) byId.set(thread.id, thread);
  return byId;
}

/** Replaces each thread's last end marker with its range ends and comment references, and drops the other markers. */
function withCommentEnds(xml: string, review: ReviewWriting): string {
  if (review.endMarkerCount === 0) return xml;
  const endsAt = new Map<number, string>();
  for (const [thread, marker] of review.lastEndMarker) {
    let ends = endsAt.get(marker) ?? "";
    for (const wordId of review.startedThreads.get(thread)!) {
      ends += el("w:commentRangeEnd", { "w:id": wordId }) + el("w:r", undefined, el("w:commentReference", { "w:id": wordId }));
    }
    endsAt.set(marker, ends);
  }
  return xml.replace(endMarkerPattern, (_, index: string) => endsAt.get(Number(index)) ?? "");
}

/** The name written for an author, remembered with the actor for `people.xml`. */
function authorNameOf(author: unknown, review: ReviewWriting): string {
  if (!isAuthor(author)) return "Unknown";
  const chosen = review.authorName(author);
  const name = typeof chosen === "string" && chosen.trim() ? chosen : author.id;
  if (!review.people.has(name)) review.people.set(name, author);
  return name;
}

/** Starts a thread's range: one Word comment for its first comment and one per reply, all over the same text. */
function startThread(thread: DocxThread, review: ReviewWriting): string {
  const wordIds: number[] = [];
  let rootParaId: string | undefined;
  for (const comment of thread.comments) {
    const wordId = review.annotationCount++;
    const paraId = paraIdOf(review.comments.length);
    review.comments.push({
      wordId,
      authorName: authorNameOf(comment.author, review),
      comment,
      paraId,
      parentParaId: rootParaId,
      isResolved: thread.isResolved,
    });
    rootParaId ??= paraId;
    wordIds.push(wordId);
  }
  review.startedThreads.set(thread.id, wordIds);
  return wordIds.map((wordId) => el("w:commentRangeStart", { "w:id": wordId })).join("");
}

function revisionAttrs(mark: Mark, review: ReviewWriting): Record<string, string | number | undefined> {
  const suggestion = mark.attrs?.suggestion;
  return {
    "w:id": review.annotationCount++,
    "w:author": authorNameOf(mark.attrs?.author, review),
    "w:date": wordDate(typeof suggestion === "string" ? review.suggestionDates.get(suggestion) : undefined),
  };
}

/** Whether written blocks end in a table, directly or as the last thing in content controls (a blockquote's). */
function endsInTable(xml: string): boolean {
  const controlEnd = "</w:sdtContent></w:sdt>";
  let end = xml.length;
  while (end >= controlEnd.length && xml.startsWith(controlEnd, end - controlEnd.length)) end -= controlEnd.length;
  return end >= 8 && xml.startsWith("</w:tbl>", end - 8);
}

/**
 * Blocks are written nested at most this deep; the writer recurses once per level. The engine refuses deeper documents,
 * but `exportDocx` takes any Doc.
 */
const maxNesting = MAX_BLOCK_DEPTH;

/**
 * Blocks that are fixed parts of their parent (rows, cells, items): kept up to two levels past maxNesting, so a table
 * or list at the limit stays whole. Deeper ones (only a malformed document nests them in each other) are flattened too.
 */
const structuralTypes = new Set(["table_row", "table_cell", "table_header", "list_item", "task_item"]);

/**
 * The blocks with every container nested past maxNesting replaced by the blocks without children inside it, in
 * document order, so its text is written as flat paragraphs. The same blocks when nothing is that deep.
 */
function withNestingCapped(blocks: readonly Block[]): readonly Block[] {
  const stack: [Block, number][] = blocks.map((block): [Block, number] => [block, 1]);
  let isTooDeep = false;
  while (stack.length > 0 && !isTooDeep) {
    const [block, depth] = stack.pop()!;
    if (depth > maxNesting) isTooDeep = true;
    for (const child of block.children ?? []) stack.push([child, depth + 1]);
  }
  return isTooDeep ? cappedBlocks(blocks, 1) : blocks;
}

/** Recurses at most maxNesting levels, plus the two structural levels kept below it. */
function cappedBlocks(blocks: readonly Block[], depth: number): Block[] {
  return blocks.flatMap((block): Block[] => {
    if (!block.children) return [block];
    if (depth < maxNesting || (structuralTypes.has(block.type) && depth < maxNesting + 2)) return [{ ...block, children: cappedBlocks(block.children, depth + 1) }];
    return blocksWithoutChildren(block.children);
  });
}

function blocksWithoutChildren(blocks: readonly Block[]): Block[] {
  const found: Block[] = [];
  const stack: Block[] = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (!block.children) {
      found.push(block);
      continue;
    }
    for (let index = block.children.length - 1; index >= 0; index--) stack.push(block.children[index]!);
  }
  return found;
}

/**
 * A picture's size in EMUs, finite and at least 1: scaled down, keeping its shape, to the page's text width and height.
 * Sizes are divided before they are multiplied, so huge ones never overflow to Infinity.
 */
function pictureExtent(width: number, height: number): { cx: number; cy: number } {
  let w = Math.min(width, Number.MAX_VALUE);
  let h = Math.min(height, Number.MAX_VALUE);
  if (w > maxImageWidth) {
    h *= maxImageWidth / w;
    w = maxImageWidth;
  }
  if (h > maxImageHeight) {
    w *= maxImageHeight / h;
    h = maxImageHeight;
  }
  return { cx: Math.max(1, Math.round(w * emuPerPixel)), cy: Math.max(1, Math.round(h * emuPerPixel)) };
}

const isPositiveSize = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

function nextRelId(ctx: ExportContext): string {
  return `rId${ctx.relationships.length + 1}`;
}

async function loadImages(
  blocks: readonly Block[],
  ctx: ExportContext,
  loadImage: (src: string) => ImageBytes | null | Promise<ImageBytes | null>,
): Promise<void> {
  const sources = new Set<string>();
  const collect = (list: readonly Block[]) => {
    for (const block of list) {
      const src = block.attrs?.src;
      if (block.type === "image" && typeof src === "string" && src && isLoadableImageSrc(src)) sources.add(src);
      if (block.children) collect(block.children);
    }
  };
  collect(blocks);
  const loaded = await mapWithLimit([...sources], imageLoadConcurrency, (src) => loadImage(src));
  // Rel ids and media names follow document order, whatever order the loads finished in.
  [...sources].forEach((src, index) => {
    const image = loaded[index];
    const extension = image ? extensionOf(image.mime) : undefined;
    // Word follows a linked picture when the file opens, so only absolute web addresses are linked.
    if (!(image && extension) && !/^https?:\/\//i.test(src)) return;
    const relId = nextRelId(ctx);
    if (image && extension) {
      const target = `media/image${ctx.media.size + 1}.${extension}`;
      ctx.media.set(`word/${target}`, image.bytes);
      ctx.mediaExtensions.set(extension, canonicalMime(image.mime));
      ctx.relationships.push({ id: relId, type: relTypes.image, target });
      const size = pixelSizeOf(image.bytes);
      ctx.imagePixelSizes.set(src, size);
      ctx.images.set(src, { kind: "embedded", relId });
    } else {
      ctx.relationships.push({ id: relId, type: relTypes.image, target: src, isExternal: true });
      ctx.images.set(src, { kind: "linked", relId });
    }
  });
}

/** Whether an image block's `src` may be loaded or linked. `data:` sources are only ever embedded, so they go to the loader as before. */
function isLoadableImageSrc(src: string): boolean {
  return /^data:/i.test(src) || isExportableImageSrc(src);
}

/** How many images `loadImage` fetches at once. */
const imageLoadConcurrency = 4;

async function mapWithLimit<T, R>(items: readonly T[], limit: number, map: (item: T) => R | Promise<R>): Promise<R[]> {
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

function blocksXml(blocks: readonly Block[], place: Placement, ctx: ExportContext): string {
  let xml = "";
  for (const block of blocks) {
    const next = blockXml(block, place, ctx);
    // Word joins two tables with nothing between them into one.
    if (xml.endsWith("</w:tbl>") && next.startsWith("<w:tbl>")) xml += el("w:p");
    xml += next;
  }
  return xml;
}

function blockXml(block: Block, place: Placement, ctx: ExportContext): string {
  switch (block.type) {
    case "paragraph": {
      const style = place.quoteDepth > 0 ? styleIds.quote : place.listIndent > 0 ? styleIds.listParagraph : undefined;
      return paragraphXml(block.content ?? [], { style, place }, ctx);
    }
    case "heading":
      return paragraphXml(block.content ?? [], { style: styleIds.heading(headingLevel(block)), place }, ctx);
    case "code_block":
      return codeBlockXml(block, place, ctx);
    case "horizontal_rule":
      return el("w:p", undefined, paragraphPropsXml({ place, hasBottomBorder: true }));
    case "image":
      return imageXml(block, place, ctx);
    case "chart":
      return chartXml(block, place, ctx);
    case "table": {
      const table = tableXml(block, ctx);
      if (table !== null) return table;
      // A table too large to read as a grid keeps its text, cell by cell.
      return blocksXml(allCellBlocks(block), place, ctx);
    }
    case "blockquote": {
      const inner = blocksXml(block.children ?? [], { ...place, quoteDepth: place.quoteDepth + 1 }, ctx);
      return sdtXml(blockquoteTag, inner || paragraphXml([], { style: styleIds.quote, place: { ...place, quoteDepth: place.quoteDepth + 1 } }, ctx));
    }
    case "bullet_list":
    case "ordered_list":
    case "task_list":
      return listXml(block, 0, place, ctx);
    default: {
      const custom = customBlockInlines(block, ctx);
      if (custom) return paragraphXml(custom, { place }, ctx);
      // Unknown types: keep their text, or their children's.
      if (block.content) return paragraphXml(block.content, { place }, ctx);
      if (block.children) return blocksXml(block.children, place, ctx);
      return "";
    }
  }
}

/** Width of the text area of the pages we write, in twips. Columns without a width share what the others leave. */
const textWidthTwips = 9360;
const twipsPerPixel = 15;
/** Narrowest a column without a width may be made, in twips. */
const minColumnTwips = 720;

function allCellBlocks(table: Block): Block[] {
  const blocks: Block[] = [];
  for (const row of table.children ?? []) for (const cell of row.children ?? []) blocks.push(...(cell.children ?? []));
  return blocks;
}

/** Column widths in twips: a column's own width, or an equal share of what the text area has left. */
function columnTwips(grid: TableGrid): number[] {
  const own = Array.from({ length: grid.columnCount }, (_, index): number | null => {
    const width = grid.columns[index]?.attrs?.width;
    return typeof width === "number" && width > 0 ? Math.max(1, Math.round(width * twipsPerPixel)) : null;
  });
  const fixed = own.reduce<number>((sum, width) => sum + (width ?? 0), 0);
  const autoCount = own.filter((width) => width === null).length;
  const share = autoCount > 0 ? Math.max(minColumnTwips, Math.floor((textWidthTwips - fixed) / autoCount)) : 0;
  return own.map((width) => width ?? share);
}

const tableBorder = { "w:val": "single", "w:sz": 4, "w:space": 0, "w:color": "auto" } as const;

/** A table as `w:tbl`, or null when it is too large to read as a grid. */
function tableXml(table: Block, ctx: ExportContext): string | null {
  const result = tableGrid(table);
  if (!result.ok) return null;
  const grid = result.value;
  if (grid.columnCount === 0 || grid.rows.length === 0) return null;
  const widths = columnTwips(grid);
  const total = widths.reduce((sum, width) => sum + width, 0);
  const spanWidth = (cell: GridCell) => widths.slice(cell.column, cell.column + cell.colspan).reduce((sum, width) => sum + width, 0);

  let xml = "";
  const caption = grid.caption;
  if (caption) xml += paragraphXml(caption.content ?? [], { style: styleIds.caption, place: topLevel }, ctx);
  const props = el(
    "w:tblPr",
    undefined,
    el("w:tblW", { "w:w": total, "w:type": "dxa" }) +
      el(
        "w:tblBorders",
        undefined,
        ["w:top", "w:left", "w:bottom", "w:right", "w:insideH", "w:insideV"].map((side) => el(side, tableBorder)).join(""),
      ) +
      el("w:tblLayout", { "w:type": "fixed" }) +
      el("w:tblCellMar", undefined, el("w:left", { "w:w": 108, "w:type": "dxa" }) + el("w:right", { "w:w": 108, "w:type": "dxa" })),
  );
  const tblGrid = el("w:tblGrid", undefined, widths.map((width) => el("w:gridCol", { "w:w": width })).join(""));

  let rows = "";
  grid.rows.forEach((row, rowIndex) => {
    let cells = "";
    for (let column = 0; column < grid.columnCount; ) {
      const cell = grid.cellAt(rowIndex, column);
      if (cell === null) {
        // A slot nobody covers is written as an empty cell.
        cells += el("w:tc", undefined, el("w:tcPr", undefined, el("w:tcW", { "w:w": widths[column]!, "w:type": "dxa" })) + el("w:p"));
        column++;
        continue;
      }
      const span = cell.colspan > 1 ? el("w:gridSpan", { "w:val": cell.colspan }) : "";
      const common = el("w:tcW", { "w:w": spanWidth(cell), "w:type": "dxa" }) + span;
      if (cell.row !== rowIndex) {
        // Covered by a cell from above: a continuation of its vertical merge.
        cells += el("w:tc", undefined, el("w:tcPr", undefined, common + el("w:vMerge")) + el("w:p"));
      } else {
        const merge = cell.rowspan > 1 ? el("w:vMerge", { "w:val": "restart" }) : "";
        let content = blocksXml(cell.block.children ?? [], topLevel, ctx);
        // A cell ends with a paragraph; a nested table (also one at the end of a blockquote) is followed by an empty one.
        if (!content || endsInTable(content)) content += el("w:p");
        cells += el("w:tc", undefined, el("w:tcPr", undefined, common + merge) + content);
      }
      column = cell.column + cell.colspan;
    }
    const header = row.attrs?.header === true ? el("w:trPr", undefined, el("w:tblHeader")) : "";
    rows += el("w:tr", undefined, header + cells);
  });
  xml += el("w:tbl", undefined, props + tblGrid + rows);
  return xml;
}

/** A custom block's text form, or null when it has none (see textFormOf: bad output counts as none). */
function customBlockInlines(block: Block, ctx: ExportContext): readonly Inline[] | null {
  const definition = ctx.customBlocks.get(block.type);
  return definition ? textFormOf(definition, block) : null;
}

function headingLevel(block: Block): number {
  const level = block.attrs?.level;
  return typeof level === "number" && level >= 1 && level <= 6 ? Math.floor(level) : 1;
}

function listKindOf(type: string): ListKind {
  return type === "ordered_list" ? "ordered" : type === "task_list" ? "task" : "bullet";
}

function isList(block: Block): boolean {
  return block.type === "bullet_list" || block.type === "ordered_list" || block.type === "task_list";
}

function isListItem(block: Block): boolean {
  return block.type === "list_item" || block.type === "task_item";
}

function listXml(list: Block, level: number, place: Placement, ctx: ExportContext): string {
  const kind = listKindOf(list.type);
  const numId = ctx.lists.length + 1;
  ctx.lists.push({ numId, kind });
  const ilvl = Math.min(level, listLevels - 1);
  const continuation: Placement = { quoteDepth: place.quoteDepth, listIndent: indentStep * (ilvl + 1) };
  let xml = "";
  for (const item of list.children ?? []) {
    // A block of another type in a list (only an unknown type can be there) is written as an item holding it.
    const children = isListItem(item) ? item.children ?? [] : [item];
    const first = children[0];
    const checked = kind === "task" ? item.type === "task_item" && item.attrs?.checked === true : undefined;
    // The item's first paragraph or heading carries the number; anything else follows an empty numbered paragraph.
    const firstIsText = first !== undefined && (first.type === "paragraph" || first.type === "heading");
    const style = firstIsText && first.type === "heading" ? styleIds.heading(headingLevel(first)) : styleIds.listParagraph;
    xml += paragraphXml(firstIsText ? first.content! : [], { style, place, numbering: { numId, ilvl }, checked }, ctx);
    for (const child of firstIsText ? children.slice(1) : children) {
      if (isList(child)) xml += listXml(child, level + 1, place, ctx);
      // A blockquote inside a list item is written as its content.
      else if (child.type === "blockquote") xml += blocksXml(child.children ?? [], continuation, ctx);
      else xml += blockXml(child, continuation, ctx);
    }
  }
  return xml;
}

interface ParagraphShape {
  readonly style?: string | undefined;
  readonly place: Placement;
  readonly numbering?: { readonly numId: number; readonly ilvl: number };
  readonly checked?: boolean | undefined;
  readonly hasBottomBorder?: boolean;
}

function paragraphPropsXml(shape: ParagraphShape): string {
  const { place, numbering } = shape;
  let props = "";
  if (shape.style) props += el("w:pStyle", { "w:val": shape.style });
  if (numbering) props += el("w:numPr", undefined, el("w:ilvl", { "w:val": numbering.ilvl }) + el("w:numId", { "w:val": numbering.numId }));
  let borders = "";
  if (place.quoteDepth > 0) borders += el("w:left", { "w:val": "single", "w:sz": 18, "w:space": 8, "w:color": "BFBFBF" });
  if (shape.hasBottomBorder) borders += el("w:bottom", { "w:val": "single", "w:sz": 6, "w:space": 1, "w:color": "auto" });
  if (borders) props += el("w:pBdr", undefined, borders);
  const quoteIndent = indentStep * place.quoteDepth;
  if (numbering) {
    // Inside a quote the list moves right with it; elsewhere the numbering definition sets the indent.
    if (quoteIndent > 0) props += el("w:ind", { "w:left": quoteIndent + indentStep * (numbering.ilvl + 1), "w:hanging": listHanging });
  } else if (quoteIndent + place.listIndent > 0) {
    props += el("w:ind", { "w:left": quoteIndent + place.listIndent });
  }
  return props ? el("w:pPr", undefined, props) : "";
}

function paragraphXml(content: readonly Inline[], shape: ParagraphShape, ctx: ExportContext): string {
  let runs = "";
  if (shape.checked !== undefined) runs += checkboxXml(shape.checked) + textRunXml(" ", []);
  runs += inlinesXml(content, ctx);
  return el("w:p", undefined, paragraphPropsXml(shape) + runs);
}

function checkboxXml(checked: boolean): string {
  const glyphFont = { "w:ascii": "MS Gothic", "w:eastAsia": "MS Gothic", "w:hAnsi": "MS Gothic" };
  const props = el(
    "w:sdtPr",
    undefined,
    el(
      "w14:checkbox",
      undefined,
      el("w14:checked", { "w14:val": checked ? 1 : 0 }) +
        el("w14:checkedState", { "w14:val": "2612", "w14:font": "MS Gothic" }) +
        el("w14:uncheckedState", { "w14:val": "2610", "w14:font": "MS Gothic" }),
    ),
  );
  const glyph = el("w:r", undefined, el("w:rPr", undefined, el("w:rFonts", glyphFont)) + el("w:t", undefined, checked ? "☒" : "☐"));
  return el("w:sdt", undefined, props + el("w:sdtContent", undefined, glyph));
}

function sdtXml(tag: string, content: string): string {
  const props = el("w:sdtPr", undefined, el("w:tag", { "w:val": tag }) + el("w15:appearance", { "w15:val": "hidden" }));
  return el("w:sdt", undefined, props + el("w:sdtContent", undefined, content));
}

const isReviewMarkType = (type: string) => type === COMMENT_MARK || type === INSERTION_MARK || type === DELETION_MARK;

function codeBlockXml(block: Block, place: Placement, ctx: ExportContext): string {
  const language = block.attrs?.language;
  // Code is plain text: only comments and suggestions stay on it.
  const content = (block.content ?? []).flatMap((inline): Inline[] => {
    const text = isTextRun(inline) ? inline.text : inline.type === "hard_break" ? "\n" : "";
    const marks = (inline.marks ?? []).filter((mark) => isReviewMarkType(mark.type));
    return text ? [marks.length > 0 ? { text, marks } : { text }] : [];
  });
  const paragraph = el("w:p", undefined, paragraphPropsXml({ style: styleIds.code, place }) + inlinesXml(content, ctx));
  return sdtXml(typeof language === "string" && language ? `${codeBlockTag}:${language}` : codeBlockTag, paragraph);
}

/** The run's link target, when documents may link to it; a refused link is written as plain text. */
function linkHref(marks: readonly Mark[] | undefined): string | undefined {
  const href = marks?.find((mark) => mark.type === "link")?.attrs?.href;
  return typeof href === "string" && href && isExportableHref(href) ? href : undefined;
}

function inlinesXml(content: readonly Inline[], ctx: ExportContext): string {
  let xml = "";
  let index = 0;
  while (index < content.length) {
    const href = linkHref(content[index]!.marks);
    let runs = "";
    while (index < content.length && linkHref(content[index]!.marks) === href) {
      runs += inlineXml(content[index]!, ctx);
      index++;
    }
    xml += href === undefined ? runs : hyperlinkXml(href, runs, ctx);
  }
  return xml;
}

function hyperlinkXml(href: string, runs: string, ctx: ExportContext): string {
  if (href.startsWith("#")) return el("w:hyperlink", { "w:anchor": href.slice(1) }, runs);
  let relId = ctx.hyperlinkRelIds.get(href);
  if (!relId) {
    relId = nextRelId(ctx);
    ctx.relationships.push({ id: relId, type: relTypes.hyperlink, target: href, isExternal: true });
    ctx.hyperlinkRelIds.set(href, relId);
  }
  return el("w:hyperlink", { "r:id": relId }, runs);
}

/** An inline as a run, inside `w:ins` / `w:del` when suggested, with the range starts and end marker of its comments. */
function inlineXml(inline: Inline, ctx: ExportContext): string {
  const marks = inline.marks ?? [];
  const review = ctx.review;
  let starts = "";
  const threads: string[] = [];
  for (const mark of marks) {
    const thread = mark.type === COMMENT_MARK ? mark.attrs?.thread : undefined;
    if (typeof thread !== "string" || !review.threads.has(thread)) continue;
    threads.push(thread);
    if (!review.startedThreads.has(thread)) starts += startThread(review.threads.get(thread)!, review);
  }
  const deletion = marks.find((mark) => mark.type === DELETION_MARK);
  const insertion = marks.find((mark) => mark.type === INSERTION_MARK);
  let run = runXml(inline, deletion !== undefined);
  if (run && deletion) run = el("w:del", revisionAttrs(deletion, review), run);
  if (run && insertion) run = el("w:ins", revisionAttrs(insertion, review), run);
  if (threads.length === 0) return starts + run;
  const marker = ++review.endMarkerCount;
  for (const thread of threads) review.lastEndMarker.set(thread, marker);
  return starts + run + endMarker(marker);
}

function runXml(inline: Inline, isDeleted: boolean): string {
  if (isTextRun(inline)) return textRunXml(inline.text, inline.marks ?? [], isDeleted);
  if (inline.type === "hard_break") return el("w:r", undefined, runPropsXml(inline.marks ?? []) + el("w:br"));
  const attrs = inline.attrs ?? {};
  const label = typeof attrs.text === "string" ? attrs.text : typeof attrs.label === "string" ? attrs.label : "";
  if (!label) return "";
  return textRunXml(inline.type === "mention" ? `@${label}` : label, inline.marks ?? [], isDeleted);
}

/** A run of text; deleted text is `w:delText`, as Word requires inside `w:del`. */
function textRunXml(text: string, marks: readonly Mark[], isDeleted = false): string {
  const textElement = isDeleted ? "w:delText" : "w:t";
  let body = "";
  for (const piece of text.split(/(\t|\r\n|\n|\r)/)) {
    if (!piece) continue;
    if (piece === "\t") body += el("w:tab");
    else if (piece === "\n" || piece === "\r" || piece === "\r\n") body += el("w:br");
    else body += `<${textElement} xml:space="preserve">${escapeText(piece)}</${textElement}>`;
  }
  return body ? el("w:r", undefined, runPropsXml(marks) + body) : "";
}

function runPropsXml(marks: readonly Mark[]): string {
  const has = (type: string) => marks.some((mark) => mark.type === type);
  let props = "";
  if (has("code")) props += el("w:rStyle", { "w:val": styleIds.inlineCode });
  else if (linkHref(marks) !== undefined) props += el("w:rStyle", { "w:val": styleIds.hyperlink });
  if (has("bold")) props += el("w:b");
  if (has("italic")) props += el("w:i");
  if (has("strike")) props += el("w:strike");
  const highlight = marks.find((mark) => mark.type === "highlight");
  const shading = highlight ? highlightXml(highlight.attrs?.color) : undefined;
  if (shading?.name) props += el("w:highlight", { "w:val": shading.name });
  if (has("underline")) props += el("w:u", { "w:val": "single" });
  if (shading?.fill) props += el("w:shd", { "w:val": "clear", "w:color": "auto", "w:fill": shading.fill });
  if (has("superscript")) props += el("w:vertAlign", { "w:val": "superscript" });
  else if (has("subscript")) props += el("w:vertAlign", { "w:val": "subscript" });
  return props ? el("w:rPr", undefined, props) : "";
}

/** Word's named highlight colors cover the common cases; any other hex color becomes run shading. */
function highlightXml(color: unknown): { name?: string; fill?: string } {
  if (typeof color === "string") {
    const hex = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(color)?.[1];
    if (hex) {
      const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
      return { fill: full.toUpperCase() };
    }
    const name = highlightNames.find((candidate) => candidate.toLowerCase() === color.toLowerCase());
    if (name) return { name };
  }
  return { name: defaultHighlight };
}

/**
 * A chart: a paragraph holding its SVG as a picture, then its data as a table, so a reader that can't draw SVG still
 * has the numbers. A chart that can't be drawn, or past `maxCharts`, is written as its title.
 */
function chartXml(block: Block, place: Placement, ctx: ExportContext): string {
  const chart = ctx.chartCount < maxCharts ? chartForDocx(block, ctx.chartFiles) : null;
  if (!chart) return paragraphXml([{ text: chartTitle(block) }], { place }, ctx);
  ctx.chartCount++;
  const addMedia = (bytes: Uint8Array, extension: string, mime: string): string => {
    const relId = nextRelId(ctx);
    const target = `media/image${ctx.media.size + 1}.${extension}`;
    ctx.media.set(`word/${target}`, bytes);
    ctx.mediaExtensions.set(extension, mime);
    ctx.relationships.push({ id: relId, type: relTypes.image, target });
    return relId;
  };
  ctx.chartStandInRelId ??= addMedia(whitePixelPng, "png", "image/png");
  const svgRelId = addMedia(strToU8(chart.svg), "svg", "image/svg+xml");
  const { cx, cy } = pictureExtent(chart.width, chart.height);
  const id = ++ctx.drawingCount;
  const name = `${chartPictureName} ${id}`;
  const blip = el(
    "a:blip",
    { "r:embed": ctx.chartStandInRelId },
    el("a:extLst", undefined, el("a:ext", { uri: svgBlipUri }, el("asvg:svgBlip", { "xmlns:asvg": svgBlipNamespace, "r:embed": svgRelId }))),
  );
  const picture = el(
    "pic:pic",
    undefined,
    el("pic:nvPicPr", undefined, el("pic:cNvPr", { id: 0, name, descr: chart.alt }) + el("pic:cNvPicPr")) +
      el("pic:blipFill", undefined, blip + el("a:stretch", undefined, el("a:fillRect"))) +
      el("pic:spPr", undefined, el("a:xfrm", undefined, el("a:off", { x: 0, y: 0 }) + el("a:ext", { cx, cy })) + el("a:prstGeom", { prst: "rect" }, el("a:avLst"))),
  );
  const inline = el(
    "wp:inline",
    { distT: 0, distB: 0, distL: 0, distR: 0 },
    el("wp:extent", { cx, cy }) +
      el("wp:effectExtent", { l: 0, t: 0, r: 0, b: 0 }) +
      el("wp:docPr", { id, name, descr: chart.alt }) +
      el("wp:cNvGraphicFramePr", undefined, el("a:graphicFrameLocks", { noChangeAspect: 1 })) +
      el("a:graphic", undefined, el("a:graphicData", { uri: ns.pic }, picture)),
  );
  let xml = el("w:p", undefined, paragraphPropsXml({ place }) + el("w:r", undefined, el("w:drawing", undefined, inline)));
  if (chart.table) xml += blocksXml([chart.table], place, ctx);
  if (chart.omittedRows > 0) xml += paragraphXml([{ text: `and ${chart.omittedRows} more ${chart.omittedRows === 1 ? "row" : "rows"}` }], { place }, ctx);
  return xml;
}

function imageXml(block: Block, place: Placement, ctx: ExportContext): string {
  const attrs = block.attrs ?? {};
  const src = typeof attrs.src === "string" ? attrs.src : "";
  const part = src ? ctx.images.get(src) : undefined;
  if (!part) return "";
  const natural = ctx.imagePixelSizes.get(src) ?? null;
  const ownWidth = isPositiveSize(attrs.width) ? attrs.width : undefined;
  const ownHeight = isPositiveSize(attrs.height) ? attrs.height : undefined;
  const naturalWidth = natural && isPositiveSize(natural.width) ? natural.width : undefined;
  const naturalHeight = natural && isPositiveSize(natural.height) ? natural.height : undefined;
  let width: number;
  let height: number;
  if (ownWidth === undefined && ownHeight === undefined) {
    width = naturalWidth ?? 300;
    height = naturalHeight ?? 150;
  } else if (ownWidth === undefined) {
    height = ownHeight!;
    width = naturalWidth && naturalHeight ? height * (naturalWidth / naturalHeight) : height;
  } else {
    width = ownWidth;
    height = ownHeight ?? (naturalWidth && naturalHeight ? width * (naturalHeight / naturalWidth) : width);
  }
  const { cx, cy } = pictureExtent(width, height);
  const alt = typeof attrs.alt === "string" ? attrs.alt : undefined;
  const id = ++ctx.drawingCount;
  const name = `Picture ${id}`;
  const blip = part.kind === "embedded" ? el("a:blip", { "r:embed": part.relId }) : el("a:blip", { "r:link": part.relId });
  const picture = el(
    "pic:pic",
    undefined,
    el("pic:nvPicPr", undefined, el("pic:cNvPr", { id: 0, name, descr: alt }) + el("pic:cNvPicPr")) +
      el("pic:blipFill", undefined, blip + el("a:stretch", undefined, el("a:fillRect"))) +
      el(
        "pic:spPr",
        undefined,
        el("a:xfrm", undefined, el("a:off", { x: 0, y: 0 }) + el("a:ext", { cx, cy })) + el("a:prstGeom", { prst: "rect" }, el("a:avLst")),
      ),
  );
  const inline = el(
    "wp:inline",
    { distT: 0, distB: 0, distL: 0, distR: 0 },
    el("wp:extent", { cx, cy }) +
      el("wp:effectExtent", { l: 0, t: 0, r: 0, b: 0 }) +
      el("wp:docPr", { id, name, descr: alt }) +
      el("wp:cNvGraphicFramePr", undefined, el("a:graphicFrameLocks", { noChangeAspect: 1 })) +
      el("a:graphic", undefined, el("a:graphicData", { uri: ns.pic }, picture)),
  );
  return el("w:p", undefined, paragraphPropsXml({ place }) + el("w:r", undefined, el("w:drawing", undefined, inline)));
}
