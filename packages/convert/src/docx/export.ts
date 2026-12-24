// Molat Doc → .docx (WordprocessingML, ECMA-376 transitional).
import { type LoadChartFile, loadChartFiles, type LoadedChartFiles, resolveChartSources } from "@molat/charts";
import { zipSync, strToU8, type Zippable } from "fflate";
import type { Actor, Block, BlockDefinition, CalloutTone, Doc, ImageAlign, Inline, Mark, SuggestionsMode } from "@molat/engine";
import { mathAsCode, mathBlockAsCode, texOf } from "@molat/engine/math";
import { calloutTone, COMMENT_MARK, DELETION_MARK, type GridCell, imageAlign, imageCaption, INSERTION_MARK, isAuthor, isBlockSuggestion, isReviewId, isTextRun, tableGrid, type TableGrid, textFormOf, withContentsWritten, withSuggestionsResolved } from "@molat/engine";
import { el, escapeText, xmlDeclaration } from "../xml.ts";
import { canonicalMime, extensionOf, fromDataUrl, imageLoadConcurrency, imageSourcesOf, mapWithLimit, pixelSizeOf, type ImageBytes } from "../image.ts";
import { checkExportSize } from "../export-size.ts";
import { calloutColors, calloutLabelType, withCalloutLabels } from "../callouts.ts";
import { withCaptionParagraphs } from "../captions.ts";
import { withNestingCapped } from "../nesting.ts";
import { officeMathFor, officeMathNamespace } from "../math-writer.ts";
import type { OfficeMath } from "../office-math.ts";
import { isExportableHref } from "../url.ts";
import { columnTwips, headingLevel, pictureExtent, pictureName, pictureSize } from "../writing.ts";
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
import { goneWithContent, trackedBreaks, trackedDoc, withoutSuggestions, type Change, type TrackedBlock, type TrackedBreaks, type TrackedMove } from "./tracked-writing.ts";
import { blockquoteTag, calloutTag, chartPictureName, commentKey, commentStretchName, maxTagLength, mentionTag, codeBlockTag, highlightNames, defaultHighlight, emuPerPixel, maxImageHeight, maxImageWidth } from "./conventions.ts";

export interface DocxExportOptions {
  /**
   * Returns the bytes of an image block's `src`. The default reads `data:` URLs only.
   * When it returns null, the image is written as a linked picture that points at `src` if `src` is an http(s) URL;
   * any other source it cannot embed is written as its alt text, and so is an image whose format Word cannot
   * hold. `data:` sources skip `isSafeImageUrl` and are only ever embedded; any other source that fails
   * `isSafeImageUrl` (as written or with character references decoded) or names a network path is never loaded or linked.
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
   * "accepted" as if all were accepted. "markup" writes them as Word's tracked changes, so accepting or rejecting them all
   * in Word gives the same: suggested text, new and removed blocks, splits, joins, moves, and changes between text,
   * headings and code or between bulleted and numbered lists. Any other change to a block is written as it is now.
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
  /** The image that each written caption belongs to. */
  readonly captions: Map<Block, Block>;
  drawingCount: number;
  /** Charts written as pictures so far, and the relationship of the PNG stand-in they share (set by the first). */
  chartCount: number;
  chartStandInRelId: string | undefined;
  /** The data of charts that keep it in a file. */
  readonly chartFiles: LoadedChartFiles;
  /** Writes formulas; null when the document has none. */
  readonly math: OfficeMath | null;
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
  /** The stretches of text each thread is on. A Word comment covers one range, so when there are more, hidden bookmarks keep them. */
  readonly stretches: Map<string, CommentStretches>;
  /** The threads of the text written last. */
  openStretches: ReadonlySet<string>;
  /** Changes to whole blocks and to paragraph marks. */
  changes: Map<Block, TrackedBlock>;
  breaks: TrackedBreaks | null;
  /** The changes to the paragraph being written. */
  paragraph: TrackedBlock | undefined;
  /** The properties written for the paragraphs that a split or a join refers to, and where those stand. */
  readonly propsOf: Map<Block, { readonly props: string; readonly place: Placement }>;
  /** The ids of the ranges of moves that have started. */
  readonly moveRangeIds: Map<TrackedMove, number>;
  /** Ids of comments and tracked changes, one sequence for both. */
  annotationCount: number;
}

interface CommentStretches {
  /** Which thread it is, for the bookmark names. */
  readonly group: number;
  /** The end marker of each stretch; the last one is still open while its thread is in `openStretches`. */
  readonly ends: number[];
}

/** Placeholder where a stretch of a thread starts; it becomes a bookmark when the thread has more than one. */
const stretchMarker = (group: number, index: number) => `<?molat-stretch ${group} ${index}?>`;
const stretchMarkerPattern = /<\?molat-stretch (\d+) (\d+)\?>/g;

/** Placeholder after a run with comment marks; only the last one of a thread becomes its range end. Escaped text never holds "<". */
const endMarker = (index: number) => `<?molat-end ${index}?>`;
const endMarkerPattern = /<\?molat-end (\d+)\?>/g;

/** Where a block sits: how deep in blockquotes and callouts, and how far a list item's later blocks are indented. */
interface Placement {
  readonly quoteDepth: number;
  readonly listIndent: number;
  /** The tone of the callout it is in, when that is closer than any blockquote. */
  readonly callout?: CalloutTone | undefined;
}

/** The date of a range that needs one, when it isn't known. */
const noDate = "1970-01-01T00:00:00Z";

const topLevel: Placement = { quoteDepth: 0, listIndent: 0 };

/** Writes a Molat document as a .docx file. */
export async function exportDocx(input: Doc, options: DocxExportOptions = {}): Promise<Uint8Array> {
  // A chart that follows a table is written with the table's data as it is now.
  const suggestionsAs = options.suggestionsAs ?? "original";
  checkExportSize(input.blocks);
  // The lines of a table of contents are not links: the file has no bookmarks for them to lead to.
  const doc = withContentsWritten(resolveChartSources(suggestionsAs === "markup" ? input : withSuggestionsResolved(input, suggestionsAs)), { links: false });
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
    captions: new Map(),
    drawingCount: 0,
    chartCount: 0,
    chartStandInRelId: undefined,
    chartFiles: await loadChartFiles(doc.blocks, options.loadChartFile),
    math: await officeMathFor(doc.blocks),
    review: {
      threads: threadsById(options.threads ?? []),
      suggestionDates: new Map((options.suggestions ?? []).map((details) => [details.suggestion, details.createdAt])),
      authorName: options.authorName ?? ((author) => author.id),
      people: new Map(),
      comments: [],
      startedThreads: new Map(),
      lastEndMarker: new Map(),
      endMarkerCount: 0,
      stretches: new Map(),
      openStretches: new Set(),
      changes: new Map(),
      breaks: null,
      paragraph: undefined,
      propsOf: new Map(),
      moveRangeIds: new Map(),
      annotationCount: 0,
    },
  };
  const capped = withLinesHoldingNothing(withNestingCapped(doc.blocks));
  const tracked = suggestionsAs === "markup" ? trackedDoc(capped, (current) => withLinesHoldingNothing(withNestingCapped(resolveChartSources(withoutSuggestions(current)).blocks))) : undefined;
  // A caption is new, removed or moved with its image. The line that names a tone is so with its callout, and comes and goes with all that is in it.
  const goneWith = goneWithContent(tracked?.changes ?? new Map());
  const replaced = (made: Block, from: Block) => {
    const change = tracked?.changes.get(from) ?? (tracked && made.type === calloutLabelType ? goneWith(from) : undefined);
    if (change) tracked?.changes.set(made, change);
    if (from.type === "image") ctx.captions.set(made, from);
  };
  const blocks = withCalloutLabels(withCaptionParagraphs(tracked?.blocks ?? capped, replaced), replaced);
  await loadImages(blocks, ctx, options.loadImage ?? fromDataUrl);
  if (tracked) {
    ctx.review.changes = tracked.changes;
    ctx.review.breaks = trackedBreaks(storiesOf(blocks, ctx), tracked);
  }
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
        "xmlns:m": ctx.math ? officeMathNamespace : undefined,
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
  const bookmarkIds = new Map<number, number>();
  const keys = new Map<number, string>();
  for (const [thread, { group, ends }] of review.stretches) {
    if (review.openStretches.has(thread)) ends.push(review.lastEndMarker.get(thread)!);
    if (ends.length === 1) continue;
    bookmarkIds.set(group, review.annotationCount);
    keys.set(group, commentKey(review.threads.get(thread)!.comments[0]!.body));
    for (const marker of ends) endsAt.set(marker, (endsAt.get(marker) ?? "") + el("w:bookmarkEnd", { "w:id": review.annotationCount++ }));
  }
  for (const [thread, marker] of review.lastEndMarker) {
    let ends = endsAt.get(marker) ?? "";
    for (const wordId of review.startedThreads.get(thread)!) {
      ends += el("w:commentRangeEnd", { "w:id": wordId }) + el("w:r", undefined, el("w:commentReference", { "w:id": wordId }));
    }
    endsAt.set(marker, ends);
  }
  return xml
    .replace(stretchMarkerPattern, (_, group: string, index: string) => {
      const firstId = bookmarkIds.get(Number(group));
      return firstId === undefined ? "" : el("w:bookmarkStart", { "w:id": firstId + Number(index), "w:name": commentStretchName(Number(group), Number(index), keys.get(Number(group))!) });
    })
    .replace(endMarkerPattern, (_, index: string) => endsAt.get(Number(index)) ?? "");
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

/**
 * Starts the threads on the text about to be written and notes which stretches start and end there. The first stretch
 * starts right after its comment does: that tells the reader whose it is when the text of the comment doesn't.
 */
function startStretches(threads: readonly string[], review: ReviewWriting): string {
  const here = new Set(threads);
  for (const thread of review.openStretches) if (!here.has(thread)) review.stretches.get(thread)!.ends.push(review.lastEndMarker.get(thread)!);
  let starts = "";
  for (const thread of here) {
    if (!review.startedThreads.has(thread)) starts += startThread(review.threads.get(thread)!, review);
    if (review.openStretches.has(thread)) continue;
    let known = review.stretches.get(thread);
    if (!known) review.stretches.set(thread, (known = { group: review.stretches.size, ends: [] }));
    starts += stretchMarker(known.group, known.ends.length);
  }
  review.openStretches = here;
  return starts;
}

/** The change an insertion or deletion mark stands for. */
const changeOf = (mark: Mark | undefined): { readonly suggestion?: unknown; readonly author?: unknown } | undefined => mark && (mark.attrs ?? {});

function revisionAttrs({ suggestion, author }: { readonly suggestion?: unknown; readonly author?: unknown }, review: ReviewWriting): Record<string, string | number | undefined> {
  return {
    "w:id": review.annotationCount++,
    "w:author": authorNameOf(author, review),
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

function nextRelId(ctx: ExportContext): string {
  return `rId${ctx.relationships.length + 1}`;
}

async function loadImages(
  blocks: readonly Block[],
  ctx: ExportContext,
  loadImage: (src: string) => ImageBytes | null | Promise<ImageBytes | null>,
): Promise<void> {
  const sources = imageSourcesOf(blocks);
  const loaded = await mapWithLimit(sources, imageLoadConcurrency, (src) => loadImage(src));
  // Rel ids and media names follow document order, whatever order the loads finished in.
  sources.forEach((src, index) => {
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

/** Blocks written as one paragraph, a picture or a chart: nothing in them would be written. */
const lineTypes: ReadonlySet<string> = new Set(["paragraph", "heading", "code_block", "horizontal_rule", "image", "chart"]);

/**
 * The blocks with every line that holds blocks, as no editor makes them, turned into a block of no known type, which is
 * written as what it holds. Undoing a suggested type that never fit gives such a line. The nesting is capped before.
 */
function withLinesHoldingNothing(blocks: readonly Block[]): readonly Block[] {
  let isChanged = false;
  const next = blocks.map((block) => {
    if (!block.children) return block;
    let children = withLinesHoldingNothing(block.children);
    const isLine = lineTypes.has(block.type) && children.length > 0;
    if (!isLine && children === block.children) return block;
    isChanged = true;
    if (!isLine) return { ...block, children };
    const { content, attrs, suggestion, ...rest } = block;
    if (content?.length) children = [{ id: `${block.id}-text`, type: block.type, content, ...(attrs ? { attrs } : {}) }, ...children];
    return { ...rest, type: "line_holding_blocks", ...(suggestion ? { suggestion } : {}), children };
  });
  return isChanged ? next : blocks;
}

/**
 * The paragraphs that are written for the blocks, one list for the body and one per table cell: each as the block it is
 * written for (a list item or a quote when it has no block of its own), with null where a table stands. Follows blockXml.
 */
function storiesOf(blocks: readonly Block[], ctx: ExportContext): (Block | null)[][] {
  const stories: (Block | null)[][] = [];
  const read = (list: readonly Block[], story: (Block | null)[]): void => {
    for (const block of list) {
      if (block.type === "table") {
        const cells = (block.children ?? []).flatMap((row) => (row.type === "table_row" ? (row.children ?? []) : []));
        for (const cell of cells) {
          const own: (Block | null)[] = [];
          stories.push(own);
          read(cell.children ?? [], own);
        }
        story.push(null);
      } else if (isList(block)) {
        for (const item of block.children ?? []) {
          const children = isListItem(item) ? (item.children ?? []) : [item];
          if (children[0]?.type !== "paragraph" && children[0]?.type !== "heading") story.push(item);
          read(children, story);
        }
      } else if (block.type === "image") {
        if (ctx.images.has(String(block.attrs?.src)) || pictureName(block)) story.push(block);
      } else if (block.type === "blockquote" && !block.children?.length) story.push(block);
      else if (block.children) read(block.children, story);
      else if (block.content || block.type === "horizontal_rule") story.push(block);
      else if (block.type === "chart") story.push(block, null);
      else if (customBlockInlines(block, ctx)) story.push(block);
    }
  };
  const body: (Block | null)[] = [];
  stories.push(body);
  read(blocks, body);
  return stories;
}

function blocksXml(blocks: readonly Block[], place: Placement, ctx: ExportContext): string {
  let xml = "";
  // Asking the text so far would copy all of it for every block.
  let endsInTable = false;
  for (const block of blocks) {
    const next = blockXml(block, place, ctx);
    if (!next) continue;
    // Word joins two tables with nothing between them into one.
    if (endsInTable && next.startsWith("<w:tbl>")) xml += el("w:p");
    xml += next;
    endsInTable = next.endsWith("</w:tbl>");
  }
  return xml;
}

/** A callout: the line that names its tone and its blocks, with a border in the tone's color. In a list item, `itemLevel` is the item's level. */
function calloutXml(block: Block, place: Placement, ctx: ExportContext, itemLevel?: number): string {
  const callout = calloutTone(block.attrs);
  const inside = { ...place, quoteDepth: place.quoteDepth + 1, callout };
  return sdtXml(`${calloutTag}:${callout}${itemLevel === undefined ? "" : `:${itemLevel}`}`, blocksXml(block.children ?? [], inside, ctx));
}

/** A blockquote. In a list item, `itemLevel` is the item's level. */
function quoteXml(block: Block, place: Placement, ctx: ExportContext, itemLevel?: number): string {
  const inside = { ...place, quoteDepth: place.quoteDepth + 1, callout: undefined };
  const inner = blocksXml(block.children ?? [], inside, ctx);
  return sdtXml(itemLevel === undefined ? blockquoteTag : `${blockquoteTag}:${itemLevel}`, inner || paragraphXml([], { style: styleIds.quote, place: inside }, ctx, block));
}

function blockXml(block: Block, place: Placement, ctx: ExportContext): string {
  switch (block.type) {
    case "paragraph": {
      const picture = ctx.captions.get(block);
      // With neither the picture nor its alt text above it, it is text like any other, not the caption of what stands before it.
      if (picture && (ctx.images.has(String(picture.attrs?.src)) || pictureName(picture))) return paragraphXml(block.content ?? [], { style: styleIds.caption, place, keepsNext: false, align: imageAlign(picture.attrs) }, ctx, block);
      return paragraphXml(block.content ?? [], { style: textStyle(place), place }, ctx, block);
    }
    case calloutLabelType:
      return paragraphXml(block.content ?? [], { style: textStyle(place), place, keepsNext: true }, ctx, block);
    case "heading":
      return paragraphXml(block.content ?? [], { style: styleIds.heading(headingLevel(block)), place }, ctx, block);
    case "code_block":
      return codeBlockXml(block, place, ctx);
    case "math_block":
      return equationXml(block, place, ctx) ?? codeBlockXml(mathBlockAsCode(block), place, ctx);
    case "horizontal_rule":
      return paragraphOf(block, { place, hasBottomBorder: true }, () => "", ctx);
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
    case "blockquote":
      return quoteXml(block, place, ctx);
    case "callout":
      return calloutXml(block, place, ctx);
    case "bullet_list":
    case "ordered_list":
    case "task_list":
      return listXml(block, 0, place, ctx);
    default: {
      const custom = customBlockInlines(block, ctx);
      if (custom) return paragraphXml(custom, { place }, ctx, block);
      // Unknown types: keep their text, or their children's.
      if (block.content) return paragraphXml(block.content, { place }, ctx, block);
      if (block.children) return blocksXml(block.children, place, ctx);
      return "";
    }
  }
}

function allCellBlocks(table: Block): Block[] {
  const blocks: Block[] = [];
  for (const row of table.children ?? []) for (const cell of row.children ?? []) blocks.push(...(cell.children ?? []));
  return blocks;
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
  if (caption) xml += paragraphXml(caption.content ?? [], { style: styleIds.caption, place: topLevel }, ctx, caption);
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
    const header = row.attrs?.header === true ? el("w:tblHeader") : "";
    const rowProps = header + changeElements(ctx.review.changes.get(row), ctx.review);
    rows += el("w:tr", undefined, (rowProps ? el("w:trPr", undefined, rowProps) : "") + cells);
  });
  xml += el("w:tbl", undefined, props + tblGrid + rows);
  return xml;
}

/** A custom block's text form, or null when it has none (see textFormOf: bad output counts as none). */
function customBlockInlines(block: Block, ctx: ExportContext): readonly Inline[] | null {
  const definition = ctx.customBlocks.get(block.type);
  return definition ? textFormOf(definition, block) : null;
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
  // The numbering of a list suggested to change between bulleted and numbered, before that.
  const set = isBlockSuggestion(list.suggestion) && list.suggestion.kind === "set" ? list.suggestion : undefined;
  const isSwitched = set !== undefined && kind !== "task" && (set.previous!.blockType === "bullet_list" || set.previous!.blockType === "ordered_list");
  if (isSwitched) ctx.lists.push({ numId: numId + 1, kind: listKindOf(set.previous!.blockType) });
  const ilvl = Math.min(level, listLevels - 1);
  const continuation: Placement = { ...place, listIndent: indentStep * (ilvl + 1) };
  let xml = "";
  for (const item of list.children ?? []) {
    // A block of another type in a list (only an unknown type can be there) is written as an item holding it.
    const children = isListItem(item) ? item.children ?? [] : [item];
    const first = children[0];
    const checked = kind === "task" ? item.type === "task_item" && item.attrs?.checked === true : undefined;
    // The item's first paragraph or heading carries the number; anything else follows an empty numbered paragraph.
    const firstIsText = first !== undefined && (first.type === "paragraph" || first.type === "heading");
    const style = firstIsText && first.type === "heading" ? styleIds.heading(headingLevel(first)) : styleIds.listParagraph;
    const previousNumbering = isSwitched ? { numId: numId + 1, ilvl, change: set } : undefined;
    xml += paragraphXml(firstIsText ? (first.content ?? []) : [], { style, place, numbering: { numId, ilvl }, checked, previousNumbering }, ctx, firstIsText ? first : item);
    for (const child of firstIsText ? children.slice(1) : children) {
      if (isList(child)) xml += listXml(child, level + 1, place, ctx);
      else if (child.type === "blockquote") xml += quoteXml(child, continuation, ctx, ilvl);
      else if (child.type === "callout") xml += calloutXml(child, continuation, ctx, ilvl);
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
  /** Whether it stays on one page with the next paragraph; as its style says when left out. */
  readonly keepsNext?: boolean;
  readonly align?: ImageAlign | undefined;
  /** What a tracked change of the list's numbering changed. */
  readonly previousNumbering?: { readonly numId: number; readonly ilvl: number; readonly change: Change } | undefined;
}

/** The style of plain text where it stands. */
function textStyle(place: Placement): string | undefined {
  return place.quoteDepth > 0 && !place.callout ? styleIds.quote : place.listIndent > 0 ? styleIds.listParagraph : undefined;
}

/** What `w:pPr` holds for a paragraph, before what is tracked for it. */
function paragraphProps(shape: ParagraphShape): string {
  const { place, numbering } = shape;
  let props = "";
  if (shape.style) props += el("w:pStyle", { "w:val": shape.style });
  if (shape.keepsNext !== undefined) props += el("w:keepNext", shape.keepsNext ? undefined : { "w:val": 0 });
  if (numbering) props += el("w:numPr", undefined, el("w:ilvl", { "w:val": numbering.ilvl }) + el("w:numId", { "w:val": numbering.numId }));
  let borders = "";
  if (place.quoteDepth > 0) borders += el("w:left", { "w:val": "single", "w:sz": 18, "w:space": 8, "w:color": place.callout ? calloutColors[place.callout] : "BFBFBF" });
  if (shape.hasBottomBorder) borders += el("w:bottom", { "w:val": "single", "w:sz": 6, "w:space": 1, "w:color": "auto" });
  if (borders) props += el("w:pBdr", undefined, borders);
  const quoteIndent = indentStep * place.quoteDepth;
  if (numbering) {
    // Inside a quote the list moves right with it; elsewhere the numbering definition sets the indent.
    if (quoteIndent > 0) props += el("w:ind", { "w:left": quoteIndent + place.listIndent + indentStep * (numbering.ilvl + 1), "w:hanging": listHanging });
  } else if (quoteIndent + place.listIndent > 0) {
    props += el("w:ind", { "w:left": quoteIndent + place.listIndent });
  }
  if (shape.align) props += el("w:jc", { "w:val": shape.align });
  return props;
}

/** `w:ins` and `w:del` elements without content, as a paragraph mark or a table row carries them. */
function changeElements(change: { readonly insertion?: Change | undefined; readonly deletion?: Change | undefined } | undefined, review: ReviewWriting): string {
  return (change?.insertion ? el("w:ins", revisionAttrs(change.insertion, review)) : "") + (change?.deletion ? el("w:del", revisionAttrs(change.deletion, review)) : "");
}

/** `w:pPr` with the changes tracked for the paragraph written for `block`: to its mark, and to its style or numbering. */
function trackedPropsXml(block: Block | undefined, shape: ParagraphShape, review: ReviewWriting): string {
  let props = paragraphProps(shape);
  let previous: { readonly props: string; readonly change: Change } | undefined;
  let mark = "";
  if (block && review.breaks) {
    const { breaks } = review;
    const { inserted, deleted, partnerOf } = breaks;
    if (inserted.has(block) || deleted.has(block)) review.propsOf.set(block, { props, place: shape.place });
    const change = review.changes.get(block);
    mark = changeElements({ insertion: change?.insertion ?? inserted.get(block), deletion: change?.deletion ?? deleted.get(block) }, review);
    if (change?.move) mark += el(change.move.element, revisionAttrs(change.move.change, review));
    const partner = partnerOf.get(block);
    const partnerProps = partner && review.propsOf.get(partner.block)?.props;
    const emptied = breaks.emptiedBefore.get(block);
    const emptiedPlace = emptied && review.propsOf.get(emptied.block)?.place;
    const set = isBlockSuggestion(block.suggestion) && block.suggestion.kind === "set" ? block.suggestion : undefined;
    // The paragraph that is left of two joined ones looks as the last of them does.
    if (partner?.kind === "split" && partnerProps !== undefined) previous = { props: partnerProps, change: partner.change };
    else if (partner?.kind === "join" && partnerProps !== undefined) {
      previous = { props, change: partner.change };
      props = partnerProps;
    } else if (emptied && emptiedPlace && shape.place.callout && !emptiedPlace.callout) {
      // It leaves the callout, whose border would keep it one.
      previous = { props, change: emptied.change };
      props = paragraphProps({ ...shape, place: emptiedPlace });
    } else if (set && textStyleOf(set.previous!, shape) !== null) previous = { props: paragraphProps({ ...shape, style: textStyleOf(set.previous!, shape)! }), change: set };
    else if (shape.previousNumbering) previous = { props: paragraphProps({ ...shape, numbering: shape.previousNumbering }), change: shape.previousNumbering.change };
  }
  if (mark) mark = el("w:rPr", undefined, mark);
  const change = previous && previous.props !== props ? el("w:pPrChange", revisionAttrs(previous.change, review), el("w:pPr", undefined, previous.props)) : "";
  return props || mark || change ? el("w:pPr", undefined, props + mark + change) : "";
}

/** The style a block of an earlier type had where the paragraph stands; null for a type that isn't written as one paragraph. */
function textStyleOf(previous: { readonly blockType: string; readonly attrs?: Block["attrs"] }, { place, numbering }: ParagraphShape): string | undefined | null {
  if (previous.blockType === "heading") return styleIds.heading(headingLevel(previous));
  if (previous.blockType === "code_block") return styleIds.code;
  if (previous.blockType !== "paragraph") return null;
  return numbering ? styleIds.listParagraph : textStyle(place);
}

/** The paragraph written for `block`, with what is tracked for it. */
function paragraphOf(block: Block | undefined, shape: ParagraphShape, runs: () => string, ctx: ExportContext): string {
  const { review } = ctx;
  const props = trackedPropsXml(block, shape, review);
  review.paragraph = block && review.changes.get(block);
  const start = block && review.breaks?.moveStarts.get(block);
  const end = block && review.breaks?.moveEnds.get(block);
  let body = "";
  if (start) {
    const attrs = revisionAttrs(start.change, review);
    review.moveRangeIds.set(start, attrs["w:id"] as number);
    // Word requires a date on the range of a move.
    body += el(`${start.element}RangeStart`, { ...attrs, "w:date": attrs["w:date"] ?? noDate, "w:name": start.name });
  }
  body += runs();
  if (end) body += el(`${end.element}RangeEnd`, { "w:id": review.moveRangeIds.get(end) });
  review.paragraph = undefined;
  return el("w:p", undefined, props + body);
}

function paragraphXml(content: readonly Inline[], shape: ParagraphShape, ctx: ExportContext, block?: Block): string {
  return paragraphOf(block, shape, () => (shape.checked === undefined ? "" : checkboxRuns(shape.checked, block, ctx)) + inlinesXml(content, ctx) + takenXml(block, ctx), ctx);
}

/** Text that was split off a block and is elsewhere now, as removed from it. */
function takenXml(block: Block | undefined, ctx: ExportContext): string {
  const taken = block && ctx.review.breaks?.takenFrom.get(block);
  if (!taken) return "";
  const { paragraph } = ctx.review;
  let xml = "";
  for (const { content, change } of taken) {
    ctx.review.paragraph = { ...paragraph, deletion: change };
    xml += inlinesXml(content, ctx);
  }
  ctx.review.paragraph = paragraph;
  return xml;
}

/** The checkbox of a to-do item and the space after it; the box of an item that is split off or joined comes and goes with that. */
function checkboxRuns(checked: boolean, block: Block | undefined, ctx: ExportContext): string {
  const { review } = ctx;
  const partner = block && review.breaks?.partnerOf.get(block);
  const change: TrackedBlock = partner ? (partner.kind === "split" ? { insertion: partner.change } : { deletion: partner.change }) : (review.paragraph ?? {});
  return changedRun((isDeleted) => checkboxXml(checked, isDeleted) + textRunXml(" ", [], isDeleted), change, review);
}

/** Runs inside the elements of the changes tracked for them. Text that is new where it was moved to is only new. */
function changedRun(runs: (isDeleted: boolean) => string, change: { readonly insertion?: Parameters<typeof revisionAttrs>[0] | undefined; readonly deletion?: Parameters<typeof revisionAttrs>[0] | undefined; readonly move?: TrackedBlock["move"] }, review: ReviewWriting): string {
  let xml = runs(change.deletion !== undefined);
  if (!xml) return "";
  if (change.deletion) xml = el("w:del", revisionAttrs(change.deletion, review), xml);
  if (change.insertion) xml = el("w:ins", revisionAttrs(change.insertion, review), xml);
  else if (change.move) xml = el(change.move.element, revisionAttrs(change.move.change, review), xml);
  return xml;
}

function checkboxXml(checked: boolean, isDeleted: boolean): string {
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
  const glyph = el("w:r", undefined, el("w:rPr", undefined, el("w:rFonts", glyphFont)) + el(isDeleted ? "w:delText" : "w:t", undefined, checked ? "☒" : "☐"));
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
  const paragraph = paragraphOf(block, { style: styleIds.code, place }, () => inlinesXml(content, ctx) + takenXml(block, ctx), ctx);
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
  const threads: string[] = [];
  for (const mark of marks) {
    const thread = mark.type === COMMENT_MARK ? mark.attrs?.thread : undefined;
    if (typeof thread !== "string" || !review.threads.has(thread)) continue;
    threads.push(thread);
  }
  // What is suggested for the text itself counts before what is suggested for its block.
  const deletion = changeOf(marks.find((mark) => mark.type === DELETION_MARK)) ?? review.paragraph?.deletion;
  const insertion = changeOf(marks.find((mark) => mark.type === INSERTION_MARK)) ?? review.paragraph?.insertion;
  const run = changedRun((isDeleted) => runXml(inline, isDeleted, ctx), { insertion, deletion, move: review.paragraph?.move }, review);
  const starts = run ? startStretches(threads, review) : threads.map((thread) => (review.startedThreads.has(thread) ? "" : startThread(review.threads.get(thread)!, review))).join("");
  if (threads.length === 0) return starts + run;
  const marker = ++review.endMarkerCount;
  // A thread on text that isn't written has no stretch to end there.
  for (const thread of threads) if (run || !review.lastEndMarker.has(thread)) review.lastEndMarker.set(thread, marker);
  return starts + run + endMarker(marker);
}

/** The font Word sets equations in. */
const mathRunProperties = (): string => el("w:rPr", undefined, el("w:rFonts", { "w:ascii": "Cambria Math", "w:hAnsi": "Cambria Math" }));

/** An equation of its own; null when its TeX can't be drawn. */
function equationXml(block: Block, place: Placement, ctx: ExportContext): string | null {
  const xml = ctx.math?.xml(texOf(block.attrs), true, mathRunProperties);
  return xml ? paragraphOf(block, { place }, () => changedRun(() => xml, ctx.review.paragraph ?? {}, ctx.review), ctx) : null;
}

function runXml(inline: Inline, isDeleted: boolean, ctx: ExportContext): string {
  if (isTextRun(inline)) return textRunXml(inline.text, inline.marks ?? [], isDeleted);
  if (inline.type === "hard_break") return el("w:r", undefined, runPropsXml(inline.marks ?? []) + el("w:br"));
  const formula = mathAsCode(inline);
  if (formula) return ctx.math?.xml(formula.text, false, mathRunProperties) ?? textRunXml(formula.text, formula.marks ?? [], isDeleted);
  const attrs = inline.attrs ?? {};
  const label = typeof attrs.text === "string" ? attrs.text : typeof attrs.label === "string" ? attrs.label : "";
  if (inline.type !== "mention") return label ? textRunXml(label, inline.marks ?? [], isDeleted) : "";
  // Someone without a name is written by id, and a content control around the text keeps the id.
  const id = typeof attrs.id === "string" ? attrs.id : "";
  if (!label && !id) return "";
  const run = textRunXml(`@${label || id}`, inline.marks ?? [], isDeleted);
  const tag = `${mentionTag}:${id}`;
  return id && tag.length <= maxTagLength ? el("w:sdt", undefined, el("w:sdtPr", undefined, el("w:alias", { "w:val": "Mention" }) + el("w:tag", { "w:val": tag })) + el("w:sdtContent", undefined, run)) : run;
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
  if (!chart) return paragraphXml([{ text: chartTitle(block) }], { place }, ctx, block);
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
  let xml = drawingParagraph(block, place, inline, ctx);
  if (chart.table) {
    const change = ctx.review.changes.get(block);
    if (change) for (const row of chart.table.children ?? []) if (row.type === "table_row") ctx.review.changes.set(row, change);
    xml += blocksXml([chart.table], place, ctx);
  }
  if (chart.omittedRows > 0) xml += paragraphXml([{ text: `and ${chart.omittedRows} more ${chart.omittedRows === 1 ? "row" : "rows"}` }], { place }, ctx);
  return xml;
}

function imageXml(block: Block, place: Placement, ctx: ExportContext): string {
  const attrs = block.attrs ?? {};
  const src = typeof attrs.src === "string" ? attrs.src : "";
  const part = src ? ctx.images.get(src) : undefined;
  if (!part) {
    const name = pictureName(block);
    return name && paragraphXml([{ text: name }], { style: textStyle(place), place, align: imageAlign(attrs) }, ctx, block);
  }
  const { width, height } = pictureSize(block, ctx.imagePixelSizes.get(src) ?? null);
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
  return drawingParagraph(block, place, inline, ctx);
}

/** A paragraph holding only a drawing. A picture stands where it was put, on one page with its caption. */
function drawingParagraph(block: Block, place: Placement, inline: string, ctx: ExportContext): string {
  const run = el("w:r", undefined, el("w:drawing", undefined, inline));
  const isCaptioned = block.type === "image" && imageCaption(block.attrs) !== "";
  const shape: ParagraphShape = { place, ...(isCaptioned ? { keepsNext: true } : {}), align: block.type === "image" ? imageAlign(block.attrs) : undefined };
  return paragraphOf(block, shape, () => changedRun(() => run, ctx.review.paragraph ?? {}, ctx.review), ctx);
}
