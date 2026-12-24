// Molat Doc → .odt (OpenDocument 1.2 text), for LibreOffice, Word, Google Docs and others.
import { resolveChartSources } from "@molat/charts";
import { zipSync, strToU8, type Zippable } from "fflate";
import type { Block, BlockDefinition, Doc, Inline, Mark } from "@molat/engine";
import { imageAlign, isTextRun, tableGrid, textFormOf, withContentsWritten, withSuggestionsResolved } from "@molat/engine";
import { mathAsCode, mathBlockAsCode, maxDrawnMath, texOf } from "@molat/engine/math";
import { chartForDocx, chartTitle, maxCharts } from "../docx/chart.ts";
import { chartPictureName, emuPerPixel, highlightNames } from "../docx/conventions.ts";
import { canonicalMime, extensionOf, fromDataUrl, imageLoadConcurrency, imageSourcesOf, mapWithLimit, pixelSizeOf, type ImageBytes } from "../image.ts";
import { checkExportSize } from "../export-size.ts";
import { withCaptionParagraphs } from "../captions.ts";
import { withNestingCapped } from "../nesting.ts";
import { isExportableHref } from "../url.ts";
import { columnTwips, headingLevel, inlineText, isHardBreak, pictureExtent, pictureName, pictureSize } from "../writing.ts";
import { el, escapeText } from "../xml.ts";
import { codeBlockStyleName, defaultHighlightHex, equationName, inlineEquationName, listStyleNames, odtMime, quoteSectionName, taskGlyphs, type ListKind } from "./conventions.ts";
import { equationXml } from "./equation.ts";
import { boldProps, contentXml, encodedStyleName, imageDescription, italicProps, manifestXml, styleNames, stylesXml } from "./parts.ts";

export interface OdtExportOptions {
  /**
   * Returns the bytes of an image block's `src`. The default reads `data:` URLs only. An image that is not loaded is
   * written as a picture linked to its `src` if that is an http(s) URL, and as its alt text otherwise. Sources that fail
   * `isSafeImageUrl` are never loaded or linked, except `data:` ones, which are only ever embedded.
   */
  readonly loadImage?: (src: string) => ImageBytes | null | Promise<ImageBytes | null>;
  /** Pending suggestions, on text and on blocks: "original" (the default) writes the document as if all were rejected, "accepted" as if all were accepted. */
  readonly suggestions?: "original" | "accepted";
  /** Custom blocks (from `defineBlock`): each is written as a paragraph of its `toInlines`, e.g. an embed as a link. */
  readonly blocks?: readonly BlockDefinition[];
}

interface ExportContext {
  /** Files under `Pictures/`, by path. */
  readonly media: Map<string, ImageBytes>;
  /** What each image source is written as: a path in the package or a web address. */
  readonly images: Map<string, { readonly href: string; readonly pixelSize: { width: number; height: number } | null }>;
  /** The image each caption's paragraph belongs to. */
  readonly captioned: ReadonlyMap<Block, Block>;
  readonly customBlocks: ReadonlyMap<string, BlockDefinition>;
  /** Automatic styles, by the XML after their name; the value is the name. */
  readonly automaticStyles: Map<string, string>;
  readonly codeBlockStyles: Set<string>;
  /** Block ids that `#block-id` links name, which get a bookmark. */
  readonly linkedIds: Set<string>;
  /** Bookmarks waiting for the next paragraph: a list or a quote has no place of its own for one. */
  readonly pendingBookmarks: string[];
  /** The content of each formula object, by its folder. */
  readonly equations: Map<string, string>;
  /** What is left of maxDrawnMath. */
  equationSizeLeft: number;
  pictureCount: number;
  chartCount: number;
  sectionCount: number;
  tableCount: number;
  brokenListCount: number;
}

/** What the blocks around one say about how its paragraphs look. */
interface Placement {
  readonly style: "body" | "quote" | "listItem" | "tableCell" | "tableHeading";
  readonly align?: "left" | "center" | "right" | undefined;
  /** Inside a list item, which holds only paragraphs, headings and lists. */
  readonly isInList: boolean;
  /** How many quotes these blocks are in. */
  readonly quoteDepth: number;
}

/** Written XML. `breaksList` marks what a list item can't hold: the list is closed before it and goes on after it. */
interface Piece {
  readonly xml: string;
  readonly breaksList: boolean;
}

const topLevel: Placement = { style: "body", isInList: false, quoteDepth: 0 };

/** Writes a Molat document as an .odt file. */
export async function exportOdt(input: Doc, options: OdtExportOptions = {}): Promise<Uint8Array> {
  checkExportSize(input.blocks);
  // A chart that follows a table is written with the table's data as it is now.
  const doc = withContentsWritten(resolveChartSources(withSuggestionsResolved(input, options.suggestions ?? "original")));
  const captioned = new Map<Block, Block>();
  const blocks = withCaptionParagraphs(withNestingCapped(doc.blocks), (made, from) => {
    if (from.type === "image") captioned.set(made, from);
  });
  const ctx: ExportContext = {
    media: new Map(),
    images: new Map(),
    captioned,
    customBlocks: new Map((options.blocks ?? []).map((block) => [block.type, block])),
    automaticStyles: new Map(),
    codeBlockStyles: new Set(),
    linkedIds: linkedIdsOf(blocks),
    pendingBookmarks: [],
    equations: new Map(),
    equationSizeLeft: maxDrawnMath,
    pictureCount: 0,
    chartCount: 0,
    sectionCount: 0,
    tableCount: 0,
    brokenListCount: 0,
  };
  await loadImages(blocks, ctx, options.loadImage ?? fromDataUrl);
  const body = blocksXml(blocks, topLevel, ctx) || paragraphXml([], topLevel, ctx);
  const automaticStyles = [...ctx.automaticStyles].map(([rest, name]) => `<style:style style:name="${name}" ${rest}`).join("");

  // Fixed timestamps make the same document produce the same bytes.
  // The second day a zip can hold: Java programs take the first for a date that didn't fit and see a longer header.
  const mtime = new Date(1980, 0, 2);
  const text = (content: string): Zippable[string] => [strToU8(content), { mtime }];
  // `mimetype` comes first and uncompressed, so a program can tell what the file is from its first bytes.
  const files: Zippable = {
    mimetype: [strToU8(odtMime), { level: 0, mtime }],
    "content.xml": text(contentXml(automaticStyles, body)),
    "styles.xml": text(stylesXml([...ctx.codeBlockStyles])),
    "META-INF/manifest.xml": text(manifestXml(ctx.media, ctx.equations.keys())),
  };
  for (const [path, { bytes }] of ctx.media) files[path] = [bytes, { level: path.endsWith(".svg") ? 6 : 0, mtime }];
  for (const [folder, xml] of ctx.equations) files[`${folder}/content.xml`] = text(xml);
  return zipSync(files);
}

function linkedIdsOf(blocks: readonly Block[]): Set<string> {
  const ids = new Set<string>();
  const visit = (list: readonly Block[]) => {
    for (const block of list) {
      for (const inline of block.content ?? []) {
        for (const mark of inline.marks ?? []) {
          const href = mark.type === "link" ? mark.attrs?.href : undefined;
          if (typeof href === "string" && href.startsWith("#") && href.length > 1) ids.add(decodedFragment(href));
        }
      }
      if (block.children) visit(block.children);
    }
  };
  visit(blocks);
  return ids;
}

function decodedFragment(href: string): string {
  try {
    return decodeURIComponent(href.slice(1));
  } catch {
    return href.slice(1);
  }
}

// ---- Styles made as they are needed ----

/** The name of the automatic style with these attributes and properties. */
function automaticStyle(family: string, attrs: string, props: string, prefix: string, ctx: ExportContext): string {
  const rest = `style:family="${family}"${attrs}>${props}</style:style>`;
  let name = ctx.automaticStyles.get(rest);
  if (name === undefined) {
    name = `${prefix}${ctx.automaticStyles.size + 1}`;
    ctx.automaticStyles.set(rest, name);
  }
  return name;
}

function paragraphStyle(place: Placement, ctx: ExportContext): string {
  const parent = encodedStyleName(styleNames[place.style]);
  if (place.align === undefined) return parent;
  return automaticStyle("paragraph", ` style:parent-style-name="${parent}"`, el("style:paragraph-properties", { "fo:text-align": place.align }), "P", ctx);
}

/** The character style for a run's marks; undefined for plain text. Code keeps no other formatting. */
function textStyle(marks: readonly Mark[], ctx: ExportContext): string | undefined {
  const has = (type: string) => marks.some((mark) => mark.type === type);
  if (has("code")) return encodedStyleName(styleNames.inlineCode);
  const highlight = marks.find((mark) => mark.type === "highlight");
  const props: Record<string, string> = {
    ...(has("bold") ? boldProps : {}),
    ...(has("italic") ? italicProps : {}),
    ...(has("underline") ? { "style:text-underline-style": "solid", "style:text-underline-width": "auto", "style:text-underline-color": "font-color" } : {}),
    ...(has("strike") ? { "style:text-line-through-style": "solid", "style:text-line-through-type": "single" } : {}),
    ...(has("superscript") ? { "style:text-position": "super 58%" } : has("subscript") ? { "style:text-position": "sub 58%" } : {}),
    ...(highlight ? { "fo:background-color": highlightHex(highlight.attrs?.color) } : {}),
  };
  return Object.keys(props).length > 0 ? automaticStyle("text", "", el("style:text-properties", props), "T", ctx) : undefined;
}

/** What Word's named highlight colors are as CSS colors; ODF only has hex ones. */
const highlightHexes: Readonly<Record<(typeof highlightNames)[number], string>> = {
  yellow: defaultHighlightHex,
  green: "#008000",
  cyan: "#00ffff",
  magenta: "#ff00ff",
  blue: "#0000ff",
  red: "#ff0000",
  darkBlue: "#00008b",
  darkCyan: "#008b8b",
  darkGreen: "#006400",
  darkMagenta: "#8b008b",
  darkRed: "#8b0000",
  darkYellow: "#808000",
  darkGray: "#a9a9a9",
  lightGray: "#d3d3d3",
  black: "#000000",
  white: "#ffffff",
};

function highlightHex(color: unknown): string {
  if (typeof color !== "string") return defaultHighlightHex;
  const digits = /^#?([0-9a-f]{3,8})$/i.exec(color)?.[1]?.toLowerCase();
  // ODF colors have no transparency, so that part of #rgba and #rrggbbaa is left out.
  if (digits && (digits.length === 3 || digits.length === 4)) return `#${[...digits.slice(0, 3)].map((digit) => digit + digit).join("")}`;
  if (digits && (digits.length === 6 || digits.length === 8)) return `#${digits.slice(0, 6)}`;
  const name = highlightNames.find((known) => known.toLowerCase() === color.toLowerCase());
  return name ? highlightHexes[name] : defaultHighlightHex;
}

// ---- Images ----

async function loadImages(blocks: readonly Block[], ctx: ExportContext, loadImage: (src: string) => ImageBytes | null | Promise<ImageBytes | null>): Promise<void> {
  const sources = imageSourcesOf(blocks);
  const loaded = await mapWithLimit(sources, imageLoadConcurrency, async (src) => {
    try {
      return await loadImage(src);
    } catch {
      // One image that can't be fetched doesn't cost the whole document.
      return null;
    }
  });
  sources.forEach((src, index) => {
    const image = loaded[index];
    if (image && extensionOf(image.mime)) ctx.images.set(src, { href: addMedia(ctx, image), pixelSize: pixelSizeOf(image.bytes) });
    else if (/^https?:\/\//i.test(src)) ctx.images.set(src, { href: src, pixelSize: null });
  });
}

function addMedia(ctx: ExportContext, image: ImageBytes): string {
  const path = `Pictures/image${ctx.media.size + 1}.${extensionOf(image.mime)}`;
  ctx.media.set(path, { bytes: image.bytes, mime: canonicalMime(image.mime) });
  return path;
}

const inches = (value: number): string => `${Math.round(value * 10_000) / 10_000}in`;

function pictureXml(href: string, name: string, size: { width: number; height: number }, alt: string): string {
  const { cx, cy } = pictureExtent(size.width, size.height);
  const emuPerInch = emuPerPixel * 96;
  // At least a ten-thousandth of an inch: a size of zero is not allowed.
  const length = (emu: number) => inches(Math.max(emu / emuPerInch, 0.0001));
  return el(
    "draw:frame",
    { "draw:name": name, "text:anchor-type": "as-char", "svg:width": length(cx), "svg:height": length(cy) },
    el("draw:image", { "xlink:href": href, "xlink:type": "simple", "xlink:show": "embed", "xlink:actuate": "onLoad" }) + imageDescription(alt),
  );
}

/** Where an image and its caption stand: as the image says, or else as what is around it. */
const placeOfImage = (image: Block, around: Placement): Placement => ({ ...around, align: imageAlign(image.attrs) ?? around.align });

function imageXml(block: Block, around: Placement, ctx: ExportContext): string {
  const place = placeOfImage(block, around);
  const { src, alt } = block.attrs ?? {};
  const image = typeof src === "string" ? ctx.images.get(src) : undefined;
  if (!image) {
    const name = pictureName(block);
    return name && paragraphXml([{ text: name }], place, ctx);
  }
  const picture = pictureXml(image.href, `Picture ${++ctx.pictureCount}`, pictureSize(block, image.pixelSize), typeof alt === "string" ? alt : "");
  return paragraphElement("text:p", { "text:style-name": paragraphStyle(place, ctx) }, picture, ctx);
}

// ---- Equations ----

/** Each is a file of its own in the package, and importers refuse packages of very many files. */
const maxEquations = 5_000;

/** An equation as a formula object in a frame; null when it can't be drawn or the document has had its share. */
function equationFrame(tex: string, isBlock: boolean, ctx: ExportContext): string | null {
  if (ctx.equations.size >= maxEquations || ctx.equationSizeLeft <= 0) return null;
  const xml = equationXml(tex, isBlock);
  ctx.equationSizeLeft -= xml?.length ?? 0;
  if (xml === null || ctx.equationSizeLeft < 0) return null;
  const number = ctx.equations.size + 1;
  const folder = `Equation ${number}`;
  ctx.equations.set(folder, xml);
  const style = automaticStyle("graphic", "", el("style:graphic-properties", { "style:vertical-pos": "middle", "style:vertical-rel": "text" }), "Equation", ctx);
  // Without a size: the program that draws it knows how large it is.
  return el(
    "draw:frame",
    { "draw:style-name": style, "draw:name": `${isBlock ? equationName : inlineEquationName} ${number}`, "text:anchor-type": "as-char" },
    el("draw:object", { "xlink:href": `./${folder}`, "xlink:type": "simple", "xlink:show": "embed", "xlink:actuate": "onLoad" }) + imageDescription(tex),
  );
}

function mathBlockXml(block: Block, place: Placement, ctx: ExportContext): string {
  const frame = equationFrame(texOf(block.attrs), true, ctx);
  if (frame === null) return codeBlockXml(mathBlockAsCode(block), ctx);
  // In a list its bullet would go to the middle with it, and in a table the column would be read as centered.
  const isFree = !place.isInList && place.style !== "tableCell" && place.style !== "tableHeading";
  return paragraphElement("text:p", { "text:style-name": paragraphStyle({ ...place, align: place.align ?? (isFree ? "center" : undefined) }, ctx) }, frame, ctx);
}

// ---- Blocks ----

function blocksXml(blocks: readonly Block[], place: Placement, ctx: ExportContext): string {
  return piecesOf(blocks, place, ctx)
    .map(({ xml }) => xml)
    .join("");
}

function piecesOf(blocks: readonly Block[], place: Placement, ctx: ExportContext): Piece[] {
  return blocks.flatMap((block) => blockPieces(block, place, ctx));
}

const inItem = (xml: string): Piece[] => (xml ? [{ xml, breaksList: false }] : []);

function blockPieces(block: Block, place: Placement, ctx: ExportContext): Piece[] {
  if (ctx.linkedIds.delete(block.id)) ctx.pendingBookmarks.push(block.id);
  switch (block.type) {
    case "heading":
      return inItem(headingXml(block, place, ctx));
    case "code_block":
      return inItem(codeBlockXml(block, ctx));
    case "math_block":
      return inItem(mathBlockXml(block, place, ctx));
    case "horizontal_rule":
      return inItem(paragraphElement("text:p", { "text:style-name": encodedStyleName(styleNames.rule) }, "", ctx));
    case "image":
      return inItem(imageXml(block, place, ctx));
    case "chart":
      return chartPieces(block, place, ctx);
    case "table":
      return tablePieces(block, place, ctx);
    case "blockquote":
      return quotePieces(block, place, ctx);
    case "bullet_list":
    case "ordered_list":
    case "task_list":
      return listPieces(block, place, ctx);
    default: {
      const definition = ctx.customBlocks.get(block.type);
      const content = (definition ? textFormOf(definition, block) : null) ?? block.content;
      const image = ctx.captioned.get(block);
      if (content) return inItem(paragraphXml(content, image ? placeOfImage(image, place) : place, ctx));
      // Unknown types keep their children's text.
      return piecesOf(block.children ?? [], place, ctx);
    }
  }
}

/** A paragraph or heading element, with the bookmarks that wait for one. */
function paragraphElement(name: "text:p" | "text:h", attrs: Readonly<Record<string, string | number | undefined>>, content: string, ctx: ExportContext): string {
  const bookmarks = ctx.pendingBookmarks.splice(0).map((id) => el("text:bookmark", { "text:name": id }));
  return el(name, attrs, bookmarks.join("") + content);
}

function paragraphXml(content: readonly Inline[], place: Placement, ctx: ExportContext): string {
  return paragraphElement("text:p", { "text:style-name": paragraphStyle(place, ctx) }, inlinesXml(content, ctx), ctx);
}

function headingXml(block: Block, place: Placement, ctx: ExportContext, before: readonly Inline[] = []): string {
  const level = headingLevel(block);
  let style = encodedStyleName(styleNames.heading(level));
  if (place.align !== undefined) style = automaticStyle("paragraph", ` style:parent-style-name="${style}"`, el("style:paragraph-properties", { "fo:text-align": place.align }), "P", ctx);
  return paragraphElement("text:h", { "text:style-name": style, "text:outline-level": level }, inlinesXml([...before, ...(block.content ?? [])], ctx), ctx);
}

function codeBlockXml(block: Block, ctx: ExportContext): string {
  const { language } = block.attrs ?? {};
  // Control characters can't be in a style's name.
  const style = codeBlockStyleName(typeof language === "string" && escapeText(language).trim() ? language.replace(/[\u0000-\u001f\ud800-\udfff\ufffe\uffff]/g, "") : null);
  ctx.codeBlockStyles.add(style);
  const code = (block.content ?? []).map((inline) => (isTextRun(inline) ? inline.text : isHardBreak(inline) ? "\n" : "")).join("");
  return paragraphElement("text:p", { "text:style-name": encodedStyleName(style) }, inlinesXml(code ? [{ text: code }] : [], ctx), ctx);
}

/** A blockquote as a section, whose margin indents everything in it. A list item can't hold one, so there its paragraphs have the quote's style. */
function quotePieces(block: Block, place: Placement, ctx: ExportContext): Piece[] {
  const inner: Placement = { ...place, style: "quote", quoteDepth: place.quoteDepth + 1 };
  if (place.isInList) return block.children?.length ? piecesOf(block.children, inner, ctx) : inItem(paragraphXml([], inner, ctx));
  // A section's margin counts from the page, not from the section around it.
  const margin = inches(Math.min(inner.quoteDepth, 10) * 0.3);
  const props = el("style:section-properties", { "fo:margin-left": margin, "fo:margin-right": "0in", "style:editable": "false" }, el("style:columns", { "fo:column-count": 1, "fo:column-gap": "0in" }));
  const style = automaticStyle("section", "", props, "Quote", ctx);
  const name = `${quoteSectionName} ${++ctx.sectionCount}`;
  return inItem(el("text:section", { "text:style-name": style, "text:name": name }, blocksXml(block.children ?? [], inner, ctx) || paragraphXml([], inner, ctx)));
}

// ---- Lists ----

function listPieces(list: Block, place: Placement, ctx: ExportContext): Piece[] {
  const kind: ListKind = list.type === "ordered_list" ? "ordered" : list.type === "task_list" ? "task" : "bullet";
  const styleName = encodedStyleName(listStyleNames[kind]);
  const start = list.attrs?.start;
  const startValue = kind === "ordered" && typeof start === "number" && Number.isSafeInteger(start) && start >= 0 && start !== 1 ? start : undefined;
  const itemPlace: Placement = { ...place, style: "listItem", isInList: true };
  const pieces: Piece[] = [];
  let items = "";
  // A list broken off has a name, which the rest of it goes on from.
  let continuedId: string | undefined;
  const closeList = (isBroken: boolean) => {
    if (!items) return;
    const id = isBroken ? `list${++ctx.brokenListCount}` : undefined;
    pieces.push({ xml: el("text:list", { "xml:id": id, "text:style-name": styleName, "text:continue-list": continuedId }, items), breaksList: false });
    continuedId = id;
    items = "";
  };
  (list.children ?? []).forEach((item, index) => {
    let content = "";
    let isContinued = false;
    const closeItem = () => {
      // After a break the rest of the item goes on without a number of its own.
      if (content) items += el(isContinued ? "text:list-header" : "text:list-item", { "text:start-value": index === 0 && !isContinued ? startValue : undefined }, content);
      content = "";
    };
    for (const piece of itemPieces(item, kind, itemPlace, ctx)) {
      if (!piece.breaksList) {
        content += piece.xml;
        continue;
      }
      closeItem();
      closeList(true);
      isContinued = true;
      pieces.push(piece);
    }
    closeItem();
  });
  // A table that ends the list: an empty rest of the list after it says that the last item holds it.
  if (continuedId !== undefined && !items) items = el("text:list-header");
  closeList(false);
  return pieces;
}

function itemPieces(item: Block, kind: ListKind, place: Placement, ctx: ExportContext): Piece[] {
  // A block of another type in a list (only an unknown type can be there) is written as an item holding it.
  const isItem = item.type === "list_item" || item.type === "task_item";
  const children = isItem ? (item.children ?? []) : [item];
  if (isItem && ctx.linkedIds.delete(item.id)) ctx.pendingBookmarks.push(item.id);
  if (kind === "task") {
    const box: Inline = { text: `${item.type === "task_item" && item.attrs?.checked === true ? taskGlyphs.done : taskGlyphs.open} ` };
    const [first, ...rest] = children;
    if (first?.type === "paragraph" || first?.type === "heading") {
      if (ctx.linkedIds.delete(first.id)) ctx.pendingBookmarks.push(first.id);
      const xml = first.type === "heading" ? headingXml(first, place, ctx, [box]) : paragraphXml([box, ...(first.content ?? [])], place, ctx);
      return [...inItem(xml), ...piecesOf(rest, place, ctx)];
    }
    return [...inItem(paragraphXml([box], place, ctx)), ...piecesOf(children, place, ctx)];
  }
  const pieces = piecesOf(children, place, ctx);
  // The item's number needs a paragraph to stand at.
  return pieces.length === 0 || pieces[0]!.breaksList ? [...inItem(paragraphXml([], place, ctx)), ...pieces] : pieces;
}

// ---- Tables and charts ----

const tableBorder = "0.5pt solid #808080";

function tablePieces(table: Block, place: Placement, ctx: ExportContext): Piece[] {
  const result = tableGrid(table);
  if (!result.ok || result.value.columnCount === 0 || result.value.rows.length === 0) {
    // A table too large to read as a grid keeps its text, cell by cell.
    return (table.children ?? []).flatMap((child) => (child.type === "table_row" ? (child.children ?? []).flatMap((cell) => piecesOf(cell.children ?? [], place, ctx)) : blockPieces(child, place, ctx)));
  }
  const grid = result.value;
  const widths = columnTwips(grid);
  const name = `Table${++ctx.tableCount}`;
  const caption = grid.caption ? paragraphElement("text:p", { "text:style-name": encodedStyleName(styleNames.tableCaption) }, inlinesXml(grid.caption.content ?? [], ctx), ctx) : "";

  const columnXml = widths.map((width) => {
    const style = automaticStyle("table-column", "", el("style:table-column-properties", { "style:column-width": inches(width / 1440) }), "Column", ctx);
    return el("table:table-column", { "table:style-name": style });
  });
  let headerColumns = 0;
  while (headerColumns < grid.columnCount && grid.columns[headerColumns]?.attrs?.header === true) headerColumns++;
  const columns = (headerColumns > 0 ? el("table:table-header-columns", undefined, columnXml.slice(0, headerColumns).join("")) : "") + columnXml.slice(headerColumns).join("");

  const cellProps = el("style:table-cell-properties", { "fo:padding": "0.05in", "fo:border": tableBorder, "style:vertical-align": "top" });
  const cellStyle = automaticStyle("table-cell", "", cellProps, "Cell", ctx);
  const cellXml = (content: string, spans: Readonly<Record<string, number | undefined>> = {}) => el("table:table-cell", { "table:style-name": cellStyle, "office:value-type": "string", ...spans }, content);

  const rows = grid.rows.map((row, rowIndex) => {
    const isHeaderRow = row.attrs?.header === true;
    let cells = "";
    for (let column = 0; column < grid.columnCount; column++) {
      const cell = grid.cellAt(rowIndex, column);
      const attrs = grid.columns[cell?.column ?? column]?.attrs;
      const isHeader = isHeaderRow || attrs?.header === true || cell?.block.type === "table_header";
      const align = attrs?.align;
      const cellPlace: Placement = { style: isHeader ? "tableHeading" : "tableCell", align: align === "left" || align === "center" || align === "right" ? align : undefined, isInList: false, quoteDepth: 0 };
      // A slot nobody covers is written as an empty cell.
      if (cell === null) cells += cellXml(paragraphXml([], cellPlace, ctx));
      else if (cell.row !== rowIndex || cell.column !== column) cells += el("table:covered-table-cell");
      else {
        cells += cellXml(blocksXml(cell.block.children ?? [], cellPlace, ctx) || paragraphXml([], cellPlace, ctx), {
          "table:number-columns-spanned": cell.colspan > 1 || cell.rowspan > 1 ? cell.colspan : undefined,
          "table:number-rows-spanned": cell.colspan > 1 || cell.rowspan > 1 ? cell.rowspan : undefined,
        });
      }
    }
    return el("table:table-row", undefined, cells);
  });
  let headerRows = 0;
  while (headerRows < grid.rows.length && grid.rows[headerRows]!.attrs?.header === true) headerRows++;
  const body = (headerRows > 0 ? el("table:table-header-rows", undefined, rows.slice(0, headerRows).join("")) : "") + rows.slice(headerRows).join("");

  const total = widths.reduce((sum, width) => sum + width, 0);
  const tableStyle = automaticStyle("table", "", el("style:table-properties", { "style:width": inches(total / 1440), "table:align": "left", "table:border-model": "collapsing", "fo:margin-bottom": "0.11in" }), "TableLook", ctx);
  const xml = el("table:table", { "table:name": name, "table:style-name": tableStyle }, columns + body);
  return [{ xml: caption + xml, breaksList: true }];
}

/** A chart as its picture, then its data as a table. One that can't be drawn, or past `maxCharts`, is written as its title. */
function chartPieces(block: Block, place: Placement, ctx: ExportContext): Piece[] {
  const chart = ctx.chartCount < maxCharts ? chartForDocx(block) : null;
  if (!chart) return inItem(paragraphXml([{ text: chartTitle(block) }], place, ctx));
  ctx.chartCount++;
  const href = addMedia(ctx, { bytes: strToU8(chart.svg), mime: "image/svg+xml" });
  const picture = pictureXml(href, `${chartPictureName} ${++ctx.pictureCount}`, chart, chart.alt);
  const pieces = inItem(paragraphElement("text:p", { "text:style-name": paragraphStyle(place, ctx) }, picture, ctx));
  if (chart.table) pieces.push(...tablePieces(chart.table, place, ctx));
  if (chart.omittedRows > 0) pieces.push(...inItem(paragraphXml([{ text: `and ${chart.omittedRows} more ${chart.omittedRows === 1 ? "row" : "rows"}` }], place, ctx)));
  return pieces;
}

// ---- Inline content ----

function linkHref(marks: readonly Mark[] | undefined): string | undefined {
  const href = marks?.find((mark) => mark.type === "link")?.attrs?.href;
  return typeof href === "string" && href && isExportableHref(href) ? href : undefined;
}

/** What a run shows, with line breaks as "\n". */
const shownText = (inline: Inline | undefined): string => (inline === undefined ? "" : isHardBreak(inline) ? "\n" : inlineText(inline).replace(/\r\n?/g, "\n"));

function inlinesXml(content: readonly Inline[], ctx: ExportContext): string {
  // Runs that show nothing would hide what a space stands next to.
  const shown = content.flatMap((inline): [Inline, string, string?][] => {
    const frame = !isTextRun(inline) && inline.type === "math" ? equationFrame(texOf(inline.attrs), false, ctx) : null;
    if (frame !== null) return [[inline, "\ufffc", frame]];
    const text = shownText(inline);
    return text === "" ? [] : [[mathAsCode(inline) ?? inline, text]];
  });
  let xml = "";
  for (let index = 0; index < shown.length; ) {
    const href = linkHref(shown[index]![0].marks);
    let runs = "";
    for (; index < shown.length && linkHref(shown[index]![0].marks) === href; index++) {
      const [inline, text, frame] = shown[index]!;
      const style = textStyle(inline.marks ?? [], ctx);
      const run = frame ?? textXml(text, shown[index - 1]?.[1].at(-1), shown[index + 1]?.[1][0]);
      runs += style === undefined ? run : el("text:span", { "text:style-name": style }, run);
    }
    xml += href === undefined ? runs : el("text:a", { "xlink:type": "simple", "xlink:href": href }, runs);
  }
  return xml;
}

/**
 * Text with its spaces kept: ODF readers join neighbouring spaces and drop those at a paragraph's edges, so only a single
 * space between two other characters is written as itself. `before` and `after` are the characters around the text.
 */
function textXml(text: string, before: string | undefined, after: string | undefined): string {
  const isOther = (char: string | undefined) => char !== undefined && !/[ \t\n]/.test(char);
  let xml = "";
  for (const match of text.matchAll(/ +|\t|\n|[^ \t\n]+/g)) {
    const piece = match[0];
    const end = match.index + piece.length;
    if (piece === "\t") xml += el("text:tab");
    else if (piece === "\n") xml += el("text:line-break");
    else if (piece[0] !== " ") xml += escapeText(piece);
    else if (piece.length === 1 && isOther(match.index > 0 ? text[match.index - 1] : before) && isOther(end < text.length ? text[end] : after)) xml += " ";
    else xml += el("text:s", { "text:c": piece.length > 1 ? piece.length : undefined });
  }
  return xml;
}
