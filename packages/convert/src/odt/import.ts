// .odt (OpenDocument text) → Molat Doc.
import type { BlockId, Doc, Inline, JsonValue, Mark } from "@molat/engine";
import { isTextRun, MAX_BLOCK_DEPTH } from "@molat/engine";
import { texOf } from "@molat/engine/math";
import { isChartPictureName } from "../docx/conventions.ts";
import { mimeOfExtension, pictureMimeOfBytes, toDataUrl } from "../image.ts";
import { normalizeInlines } from "../inline-runs.ts";
import { isElement, leadingCheckbox, marksOf, randomIds, safeHref, tableFromCells, uploadImages, type DraftCell, type MutableBlock, type PendingImage, type RunLook } from "../reading.ts";
import { isExportableImageSrc } from "../url.ts";
import { childElements, decodeXmlBytes, findDescendant, firstChild, parseXml, textOf, XmlSyntaxError, type XmlElement } from "../xml.ts";
import { readZip, ZipError } from "../zip.ts";
import { isInlineEquationName, isQuoteSectionName, listStyleNames } from "./conventions.ts";
import { maxEquationBytes, readEquation, type ReadEquation } from "./equation.ts";
import { emptyElement, lengthInPixels, listNumber, readOdtStyles, type OdtStyles, type ParagraphLook } from "./styles.ts";

export interface OdtImportOptions {
  /** Stores an embedded image and returns the `src` to use for it. The default makes a `data:` URL. */
  readonly uploadImage?: (bytes: Uint8Array, mime: string) => string | Promise<string>;
  /** Makes a new block id. The default makes short random ids, unique within the document. */
  readonly createId?: () => BlockId;
  /** Largest total size of the parts we unpack, in bytes. Bigger files are refused. Default 256 MiB. */
  readonly maxUnpackedBytes?: number;
}

/** An .odt file that cannot be read. `code` is stable; `fix` says what to do about it. */
export class OdtImportError extends Error {
  readonly code: "not_an_odt" | "invalid_xml" | "too_large";
  readonly fix: string;

  constructor(code: "not_an_odt" | "invalid_xml" | "too_large", message: string, fix: string) {
    super(message);
    this.code = code;
    this.fix = fix;
    this.name = "OdtImportError";
  }
}

/**
 * Reads an OpenDocument text (.odt) into a Molat document. Tracked changes are read as accepted and comments are left
 * out. Footnotes and endnotes keep their number in the text, and their own text comes after a line at the end.
 */
export async function importOdt(file: Uint8Array | ArrayBuffer, options: OdtImportOptions = {}): Promise<Doc> {
  const files = unzip(file instanceof Uint8Array ? file : new Uint8Array(file), options.maxUnpackedBytes ?? 256 * 1024 * 1024);
  if (isEncrypted(files)) throw new OdtImportError("not_an_odt", "The file is protected with a password.", "Save it without a password, then import it again.");
  const content = readXml(files, "content.xml");
  const text = firstChild(firstChild(content, "office:body"), "office:text");
  if (!text) {
    throw content
      ? new OdtImportError("not_an_odt", "The file is an OpenDocument file of another kind, such as a spreadsheet or a presentation.", "Pass a text document saved as .odt.")
      : new OdtImportError("not_an_odt", "The file has no content.xml part.", "Pass a text document saved as .odt.");
  }
  const ctx: ReadContext = {
    files,
    styles: readOdtStyles([content, readXml(files, "styles.xml")]),
    createId: options.createId ?? randomIds(),
    pendingImages: [],
    anchors: new Map(),
    outline: new Map(),
    internalLinks: [],
    notes: [],
    nextNumberByStyle: new Map(),
    nextNumberByList: new Map(),
    waitingAnchors: [],
    lastListIn: new WeakMap(),
    equations: new Map(),
    expansionLeft: maxExpansion,
    tableDepth: 0,
    tableCellCount: 0,
  };
  const blocks = readBlocks(text.children.filter(isElement), { depth: 1, isInQuote: false }, ctx);
  append(blocks, readNotes(ctx));
  await uploadImages(ctx.pendingImages, options.uploadImage ?? ((bytes, mime) => toDataUrl({ bytes, mime })));
  if (blocks.length === 0) blocks.push(textBlock("paragraph", [], ctx));
  pointLinksAtBlocks(ctx);
  return { blocks };
}

// ---- Package ----

type PackageFiles = ReadonlyMap<string, Uint8Array>;

/** More entries than any real document has. */
const maxEntries = 10_000;
/** The parts we read, and pictures: programs keep them in different folders, and stand-ins for embedded objects have no extension. */
const neededPart = /^(content\.xml|styles\.xml|META-INF\/manifest\.xml|ObjectReplacements\/.+|.+\.(png|jpe?g|gif|bmp|tiff?|webp|svg|emf|wmf))$/i;
/** An embedded object: a formula, or a sheet or chart, which can be large. */
const objectPart = /.\/content\.xml$/i;

function unzip(bytes: Uint8Array, maxUnpackedBytes: number): PackageFiles {
  try {
    return readZip(bytes, { maxEntries, maxUnpackedBytes, isNeeded: (name, size) => neededPart.test(name) || (objectPart.test(name) && size <= maxEquationBytes) });
  } catch (error) {
    if (error instanceof ZipError && error.reason === "too_large") {
      throw new OdtImportError(
        "too_large",
        `The package is refused: ${error.message}`,
        "Remove large embedded media, or raise maxUnpackedBytes if the file is trusted. A package written by an office app never has overlapping entries.",
      );
    }
    throw new OdtImportError(
      "not_an_odt",
      `The file is not a readable zip package: ${error instanceof Error ? error.message : String(error)}`,
      "Pass the bytes of an .odt file. Single-file .fodt documents are not supported; save them as .odt first.",
    );
  }
}

function readXml(files: PackageFiles, path: string): XmlElement | undefined {
  const bytes = files.get(path);
  if (!bytes) return undefined;
  try {
    return parseXml(decodeXmlBytes(bytes));
  } catch (error) {
    if (error instanceof XmlSyntaxError) {
      throw new OdtImportError("invalid_xml", `${path} is not well-formed XML: ${error.message}.`, "Open and re-save the file in LibreOffice or Word to repair it.");
    }
    throw error;
  }
}

/** The manifest names how each encrypted part was encrypted. */
function isEncrypted(files: PackageFiles): boolean {
  const manifest = readXml(files, "META-INF/manifest.xml");
  return manifest !== undefined && findDescendant(manifest, "manifest:encryption-data") !== undefined;
}

// ---- Reading the body ----

interface ReadContext {
  readonly files: PackageFiles;
  readonly styles: OdtStyles;
  readonly createId: () => BlockId;
  readonly pendingImages: PendingImage[];
  /** The block each bookmark and table name stands in. */
  readonly anchors: Map<string, MutableBlock>;
  /** The first heading with each text, for links to a heading by its text. */
  readonly outline: Map<string, MutableBlock>;
  /** Attributes of link marks to a place in this document. */
  readonly internalLinks: { href: string }[];
  /** Footnotes and endnotes, in the order the text names them. */
  readonly notes: XmlElement[];
  /** The number after a list's last one, by level and list style, and by list id, for a list that goes on where another ended. */
  readonly nextNumberByStyle: Map<string, number>;
  readonly nextNumberByList: Map<string, number>;
  /** Bookmarks read in the paragraph at hand, waiting for its block. */
  waitingAnchors: string[];
  /** Where the last list is in blocks someone goes on after, and how many of them were looked at to find it. */
  readonly lastListIn: WeakMap<MutableBlock[], { readonly index: number; readonly count: number }>;
  /** Each embedded object read so far, by its path: null for one that isn't a formula. */
  readonly equations: Map<string, ReadEquation | null>;
  /** What is left of maxExpansion. */
  expansionLeft: number;
  /** How many tables the reader is inside (a table in a cell is one deeper). */
  tableDepth: number;
  /** Cells read so far in the whole document, nested tables included. */
  tableCellCount: number;
}

/** Where blocks are read into. */
interface Place {
  /** The level of the blocks read: 1 at the top of the document. */
  readonly depth: number;
  /** Directly inside a quote section, where a paragraph in the quote style is just one of its paragraphs. */
  readonly isInQuote: boolean;
}

/**
 * A few bytes of a file can stand for a lot of content: a count of spaces, or of copies of a cell or row. All of them
 * together may add this many characters and elements.
 */
const maxExpansion = 1_000_000;

function expand(size: number, ctx: ReadContext): void {
  ctx.expansionLeft -= size;
  if (ctx.expansionLeft < 0) {
    throw new OdtImportError("too_large", "The document is refused: its repeated spaces and table cells add too much content.", "Remove repeated empty rows and long runs of spaces, then save it again.");
  }
}

/** One body-level item before quotes and code lines are grouped. */
interface Line {
  readonly block: MutableBlock;
  readonly role: "block" | "quote" | "code" | "caption";
}

function readBlocks(elements: readonly XmlElement[], place: Place, ctx: ReadContext): MutableBlock[] {
  const flow = new Flow(place, ctx);
  readInto(flow, elements, place, ctx);
  return flow.finish();
}

/** Collects blocks, joining neighbouring quote paragraphs into one quote and neighbouring code lines into one code block. */
class Flow {
  readonly blocks: MutableBlock[];
  readonly #place: Place;
  readonly #ctx: ReadContext;
  #quote: MutableBlock[] = [];
  #code: MutableBlock[] = [];
  /** The last list here, with its style: a later one can go on in it. */
  #list: { readonly styleName: string; readonly index: number } | null = null;
  /** The paragraph just read, if it is a caption: it belongs to a table right after it. */
  #caption: MutableBlock | null = null;

  /** `blocks` are the ones already read, when this goes on after them. */
  constructor(place: Place, ctx: ReadContext, blocks: MutableBlock[] = []) {
    this.#place = place;
    this.#ctx = ctx;
    this.blocks = blocks;
    if (blocks.length === 0) return;
    // An item can go on many times, so each time only the blocks added since are looked at.
    const known = ctx.lastListIn.get(blocks) ?? { index: -1, count: 0 };
    let index = blocks.length - 1;
    while (index >= known.count && !listTypes.has(blocks[index]!.type)) index--;
    if (index < known.count) index = known.index;
    ctx.lastListIn.set(blocks, { index, count: blocks.length });
    if (index >= 0) this.#list = { styleName: ownStyleOf(blocks[index]!.type), index };
  }

  push({ block, role }: Line): void {
    this.#caption = role === "caption" ? block : null;
    if (role === "quote" && !this.#place.isInQuote && this.#place.depth < MAX_BLOCK_DEPTH) {
      this.#endCode();
      this.#quote.push(block);
      return;
    }
    this.#endQuote();
    if (role === "code") {
      this.#code.push(block);
      return;
    }
    this.#endCode();
    this.blocks.push(block);
  }

  /** The caption paragraph right before a table, taken out of the flow. */
  takeCaption(): MutableBlock | null {
    const caption = this.#caption;
    this.#caption = null;
    if (caption) this.blocks.pop();
    return caption;
  }

  pushList(list: MutableBlock, styleName: string): void {
    this.push({ block: list, role: "block" });
    this.#list = { styleName, index: this.blocks.length - 1 };
  }

  /** The last item of the list just read, at most this many levels deep; null after anything but a list. */
  lastItem(levels: number): MutableBlock | null {
    if (this.#quote.length > 0 || this.#code.length > 0) return null;
    let item: MutableBlock | null = null;
    for (let list = this.blocks.at(-1), level = 0; level < levels && list && listTypes.has(list.type); level++) {
      item = list.children!.at(-1)!;
      list = item.children!.at(-1);
    }
    return item;
  }

  /**
   * The last list, when it has this style and nothing came after it. Our export breaks a list off for a table: with
   * `isOwn`, a table and what follows it move into the last item.
   */
  continuedList(styleName: string, isOwn: boolean): MutableBlock | null {
    this.#endQuote();
    this.#endCode();
    const open = this.#list;
    if (!open || open.styleName !== styleName) return null;
    const isRightAfter = open.index === this.blocks.length - 1;
    if (!isRightAfter && !(isOwn && this.blocks[open.index + 1]?.type === "table")) return null;
    // The blocks go two levels down; ones that would pass the limit there stay where they are.
    if (!isRightAfter && this.#place.depth + 1 + heightOf(this.blocks, open.index + 1) > MAX_BLOCK_DEPTH) {
      // Nor will they fit later, with more of them.
      this.#list = null;
      return null;
    }
    const list = this.blocks[open.index]!;
    append(list.children!.at(-1)!.children!, this.blocks.splice(open.index + 1));
    // Blocks added from here on have not been looked at.
    this.#ctx.lastListIn.set(this.blocks, { index: open.index, count: open.index + 1 });
    return list;
  }

  finish(): MutableBlock[] {
    this.#endQuote();
    this.#endCode();
    return this.blocks;
  }

  #endQuote(): void {
    if (this.#quote.length === 0) return;
    this.blocks.push({ id: this.#ctx.createId(), type: "blockquote", children: this.#quote });
    this.#quote = [];
  }

  #endCode(): void {
    const [first, ...rest] = this.#code;
    if (!first) return;
    for (const line of rest) {
      first.content!.push({ text: "\n" });
      append(first.content!, line.content!);
      // Links to a later line now lead to the whole block.
      line.id = first.id;
    }
    first.content = normalizeInlines(first.content!);
    this.blocks.push(first);
    this.#code = [];
  }
}

/** Adds to the end. `push(...items)` fails on more items than a call can take. */
function append<T>(list: T[], items: readonly T[]): void {
  for (const item of items) list.push(item);
}

/** How many levels the blocks from an index on span. */
function heightOf(blocks: readonly MutableBlock[], from: number): number {
  let height = 0;
  for (let level: readonly MutableBlock[] = blocks.slice(from); level.length > 0; level = level.flatMap(({ children }) => children ?? [])) height++;
  return height;
}

/** Elements whose text is not part of the document as it reads. */
const isLeftOut = (name: string): boolean =>
  name === "text:tracked-changes" || name === "office:annotation" || name === "office:forms" || name === "office:event-listeners" || name === "text:script" || /-(decls|source)$/.test(name);

function readInto(flow: Flow, elements: readonly XmlElement[], place: Place, ctx: ReadContext): void {
  for (let index = 0; index < elements.length; index++) {
    const element = elements[index]!;
    switch (element.name) {
      case "text:p":
      case "text:h":
        readIndented(flow, element, place, ctx);
        break;
      case "text:list":
        readList(flow, element, undefined, 1, place, ctx);
        break;
      case "text:numbered-paragraph": {
        // A list written as paragraphs that each name their list.
        const items: XmlElement[] = [];
        for (let next = elements[index]; next?.name === "text:numbered-paragraph"; next = elements[++index]) items.push({ ...next, name: "text:list-item" });
        index--;
        readList(flow, { ...element, name: "text:list", children: items }, undefined, 1, place, ctx);
        break;
      }
      case "table:table":
        readTable(flow, element, place, ctx);
        break;
      case "text:section": {
        const isQuote = isQuoteSectionName(element.attrs["text:name"]) && place.depth < MAX_BLOCK_DEPTH;
        if (!isQuote) {
          readInto(flow, element.children.filter(isElement), place, ctx);
          break;
        }
        const children = readBlocks(element.children.filter(isElement), { depth: place.depth + 1, isInQuote: true }, ctx);
        if (children.length === 0) children.push(textBlock("paragraph", [], ctx));
        flow.push({ block: { id: ctx.createId(), type: "blockquote", children }, role: "block" });
        break;
      }
      case "draw:frame":
        // An equation is read as a paragraph with only it.
        if (equationIn(element, ctx)) for (const line of readParagraph({ name: "text:p", attrs: {}, children: [element] }, place, ctx)) flow.push(line);
        else for (const block of readFrame(element, place, ctx)) flow.push({ block, role: "block" });
        break;
      default:
        // Indexes, groups of shapes and shapes hold paragraphs of their own.
        if (!isLeftOut(element.name)) readInto(flow, element.children.filter(isElement), place, ctx);
    }
  }
}

/** The left margin of each further list level in most programs: half an inch. */
const listIndent = 48;

/** Reads a paragraph. One moved in from the left right after a list goes on with the item it lines up with. */
function readIndented(flow: Flow, element: XmlElement, place: Place, ctx: ReadContext): void {
  const { indent } = ctx.styles.paragraph(element.attrs["text:style-name"]);
  const levels = element.name === "text:p" && indent >= listIndent / 2 ? Math.min(Math.max(1, Math.round(indent / listIndent)), MAX_BLOCK_DEPTH) : 0;
  const item = flow.lastItem(levels);
  const lines = readParagraph(element, item ? { depth: place.depth + 2 * levels, isInQuote: false } : place, ctx);
  if (item) append(item.children!, lines.map(({ block }) => block));
  else for (const line of lines) flow.push(line);
}

function textBlock(type: string, content: Inline[], ctx: ReadContext, attrs?: Record<string, JsonValue>): MutableBlock {
  return attrs ? { id: ctx.createId(), type, attrs, content } : { id: ctx.createId(), type, content };
}

// ---- Paragraphs ----

function readParagraph(element: XmlElement, place: Place, ctx: ReadContext): Line[] {
  const look = ctx.styles.paragraph(element.attrs["text:style-name"]);
  const role: ParagraphLook["role"] = element.name === "text:h" ? { kind: "heading", level: Math.min(listNumber(element.attrs["text:outline-level"]) || 1, 6) } : look.role;
  const paragraph = new ParagraphReader(place, ctx);
  paragraph.read(element, look.look, undefined);
  const { segments } = paragraph;
  // Bookmarks here go on to the chart's data.
  if (paragraph.holdsChart && segments.length === 1 && (segments[0] as Inline[]).length === 0) return [];
  const anchors = ctx.waitingAnchors.splice(0);

  const makeText = (content: Inline[]): MutableBlock => {
    switch (role.kind) {
      case "heading": {
        const block = textBlock("heading", content, ctx, { level: role.level });
        const text = plainText(content).trim();
        if (text && !ctx.outline.has(text)) ctx.outline.set(text, block);
        return block;
      }
      case "code":
      case "codeBlock":
        return textBlock("code_block", codeContent(content), ctx, { language: role.kind === "codeBlock" ? role.language : null });
      default:
        return textBlock("paragraph", content, ctx);
    }
  };
  const lineRole = role.kind === "heading" || role.kind === "codeBlock" || role.kind === "paragraph" ? "block" : role.kind;
  let lines: Line[];
  if (segments.length === 1) {
    const content = normalizeInlines(segments[0] as Inline[]);
    const equation = content.length === 1 && !isTextRun(content[0]!) && content[0]!.type === "math" && !paragraph.holdsInlineEquation ? content[0]!.attrs : undefined;
    const isRule = content.length === 0 && look.hasRule && role.kind !== "heading";
    if (equation && (role.kind === "paragraph" || role.kind === "quote")) lines = [{ block: { id: ctx.createId(), type: "math_block", attrs: { ...equation } }, role: lineRole }];
    else lines = [isRule ? { block: { id: ctx.createId(), type: "horizontal_rule" }, role: "block" } : { block: makeText(content), role: lineRole }];
  } else {
    // Text is split around the pictures and boxes in it. A caption with a picture stays a paragraph, so the picture is kept.
    lines = segments.flatMap((segment): Line[] => {
      if (!Array.isArray(segment)) return [{ block: segment, role: "block" }];
      const content = normalizeInlines(segment);
      return content.length > 0 ? [{ block: makeText(content), role: lineRole === "caption" ? "block" : lineRole }] : [];
    });
    if (lines.length === 0) lines = [{ block: makeText([]), role: lineRole }];
  }
  for (const name of anchors) if (!ctx.anchors.has(name)) ctx.anchors.set(name, lines[0]!.block);
  return lines;
}

const plainText = (content: readonly Inline[]): string => content.map((inline) => (isTextRun(inline) ? inline.text : inline.type === "hard_break" ? "\n" : inline.type === "math" ? texOf(inline.attrs) : "")).join("");

/** Code is plain text, with its line breaks as newlines. */
function codeContent(content: readonly Inline[]): Inline[] {
  const text = plainText(content);
  return text ? [{ text }] : [];
}

/** Reads what a paragraph holds: text with marks, and the pictures and boxes in it as blocks of their own. */
class ParagraphReader {
  /** Text and blocks in turn, starting and ending with text. */
  readonly segments: (Inline[] | MutableBlock)[] = [[]];
  readonly #place: Place;
  readonly #ctx: ReadContext;
  holdsChart = false;
  /** Whether an equation here was written as one in a line of text. */
  holdsInlineEquation = false;
  /** ODF joins neighbouring white space into one space, and drops it at the start. */
  #dropsSpace = true;

  constructor(place: Place, ctx: ReadContext) {
    this.#place = place;
    this.#ctx = ctx;
  }

  #push(inline: Inline): void {
    (this.segments.at(-1) as Inline[]).push(inline);
  }

  #pushText(text: string, marks: readonly Mark[]): void {
    if (text) this.#push(marks.length > 0 ? { text, marks } : { text });
  }

  #pushBlocks(blocks: readonly MutableBlock[]): void {
    for (const block of blocks) this.segments.push(block, []);
  }

  read(element: XmlElement, look: RunLook, link: LinkTarget | undefined): void {
    const ctx = this.#ctx;
    const marks = marksOf(look, link?.href);
    // The link mark's attributes are shared, so a link into the document can be pointed at its block at the end.
    if (link && marks[0]?.type === "link") marks[0] = { type: "link", attrs: link };
    for (const child of element.children) {
      if (typeof child === "string") {
        let text = child.replace(/[ \t\r\n]+/g, " ");
        if (this.#dropsSpace && text.startsWith(" ")) text = text.slice(1);
        if (text) this.#dropsSpace = text.endsWith(" ");
        this.#pushText(text, marks);
        continue;
      }
      switch (child.name) {
        case "text:s": {
          const count = Math.max(listNumber(child.attrs["text:c"]) ?? 1, 1);
          if (count > 1) expand(count, ctx);
          this.#pushText(" ".repeat(count), marks);
          this.#dropsSpace = false;
          break;
        }
        case "text:tab":
          this.#pushText("\t", marks);
          this.#dropsSpace = false;
          break;
        case "text:line-break":
          this.#push({ type: "hard_break" });
          this.#dropsSpace = false;
          break;
        case "text:span":
          this.read(child, { ...look, ...ctx.styles.run(child.attrs["text:style-name"]) }, link);
          break;
        case "text:a":
          this.read(child, look, linkTarget(child.attrs["xlink:href"], ctx) ?? link);
          break;
        case "text:bookmark":
        case "text:bookmark-start":
          if (child.attrs["text:name"] !== undefined) ctx.waitingAnchors.push(child.attrs["text:name"]);
          break;
        case "text:note": {
          const citation = firstChild(child, "text:note-citation");
          this.#pushText(citation ? textOf(citation) : "", marksOf({ superscript: true }, undefined));
          this.#dropsSpace = false;
          ctx.notes.push(child);
          break;
        }
        case "text:ruby":
          this.read(firstChild(child, "text:ruby-base") ?? emptyElement, look, link);
          this.#readRubyText(child, marks);
          break;
        case "draw:frame":
          // The picture of a chart we wrote only draws the data table that follows it, so it is not read as an image.
          if (isChartPictureName(child.attrs["draw:name"])) this.holdsChart = true;
          else this.#readFrame(child, marks);
          break;
        case "draw:a":
        case "draw:g":
          this.#pushBlocks(this.#outsideParagraph(() => readBlocks(child.children.filter(isElement), { ...this.#place, isInQuote: false }, ctx)));
          break;
        default:
          if (isLeftOut(child.name)) break;
          // A shape's own paragraphs are blocks; anything else is a field, which shows its text.
          if (child.name.startsWith("draw:")) this.#pushBlocks(this.#outsideParagraph(() => readBlocks(child.children.filter(isElement), { ...this.#place, isInQuote: false }, ctx).filter(hasContent)));
          else this.read(child, look, link);
      }
    }
  }

  #readFrame(frame: XmlElement, marks: readonly Mark[]): void {
    const equation = equationIn(frame, this.#ctx);
    const blocks = equation && "tex" in equation ? [] : readFrame(frame, this.#place, this.#ctx);
    // A formula we can't edit is best told by its picture, then by its text.
    if (!equation || blocks.some(({ type }) => type === "image")) return this.#pushBlocks(blocks);
    if ("tex" in equation) this.#push({ type: "math", attrs: { tex: equation.tex }, ...(marks.length > 0 ? { marks } : {}) });
    else this.#pushText(equation.text, [...marks.filter(({ type }) => type !== "code"), { type: "code" }]);
    this.holdsInlineEquation ||= isInlineEquationName(frame.attrs["draw:name"]);
    this.#dropsSpace = false;
  }

  /** The pronunciation written above some text goes after it, in brackets. */
  #readRubyText(ruby: XmlElement, marks: readonly Mark[]): void {
    const text = firstChild(ruby, "text:ruby-text");
    const above = text ? textOf(text).trim() : "";
    if (above) this.#pushText(`(${above})`, marks);
  }

  /** Reads blocks inside this paragraph; the bookmarks it has so far stay its own. */
  #outsideParagraph(read: () => MutableBlock[]): MutableBlock[] {
    return outsideParagraph(this.#ctx, read);
  }
}

function outsideParagraph(ctx: ReadContext, read: () => MutableBlock[]): MutableBlock[] {
  const own = ctx.waitingAnchors;
  ctx.waitingAnchors = [];
  const blocks = read();
  append(own, ctx.waitingAnchors);
  ctx.waitingAnchors = own;
  return blocks;
}

/** An empty shape holds one empty paragraph, which says nothing. */
const hasContent = (block: MutableBlock): boolean => block.content === undefined || block.content.length > 0;

// ---- Links ----

type LinkTarget = { href: string };

function linkTarget(href: string | undefined, ctx: ReadContext): LinkTarget | undefined {
  const safe = safeHref(href);
  if (safe === undefined) return undefined;
  const target = { href: safe };
  if (safe.startsWith("#")) ctx.internalLinks.push(target);
  return target;
}

/** Links to a bookmark, heading or table lead to its block. A link to anything else keeps its target. */
function pointLinksAtBlocks(ctx: ReadContext): void {
  for (const link of ctx.internalLinks) {
    let name = link.href.slice(1);
    try {
      name = decodeURIComponent(name);
    } catch {
      // Not encoded: the name is as written.
    }
    // LibreOffice adds what kind of place a link leads to: "#2.1.Results|outline", "#Table1|table".
    const [, place, kind] = /^(.*)\|(outline|table)$/s.exec(name) ?? [];
    const block =
      kind === "outline" ? (ctx.outline.get(place!.trim()) ?? ctx.outline.get(place!.replace(/^(\d+\.)*\d*\.?\s*/, "").trim())) : ctx.anchors.get(kind === "table" ? tableAnchor(place!) : name);
    if (block) link.href = `#${encodeURIComponent(block.id)}`;
  }
}

/** Tables and bookmarks can have the same name. */
const tableAnchor = (name: string): string => `\u0000table\u0000${name}`;

// ---- Notes ----

function readNotes(ctx: ReadContext): MutableBlock[] {
  const blocks: MutableBlock[] = [];
  // A note can hold a note, which joins the end of the list.
  for (let index = 0; index < ctx.notes.length; index++) {
    const note = ctx.notes[index]!;
    const citation = firstChild(note, "text:note-citation");
    const body = readBlocks((firstChild(note, "text:note-body")?.children ?? []).filter(isElement), { depth: 1, isInQuote: false }, ctx);
    const label: Inline[] = citation && textOf(citation) ? [{ text: textOf(citation), marks: [{ type: "superscript" }] }, { text: " " }] : [];
    const first = body[0];
    if (first?.type === "paragraph") first.content = normalizeInlines([...label, ...first.content!]);
    else body.unshift(textBlock("paragraph", label, ctx));
    append(blocks, body);
  }
  return blocks.length > 0 ? [{ id: ctx.createId(), type: "horizontal_rule" }, ...blocks] : [];
}

// ---- Pictures ----

/** A frame's picture, or the blocks of its text box or table. A frame gives the same picture in several formats, best first. */
function readFrame(frame: XmlElement, place: Place, ctx: ReadContext): MutableBlock[] {
  const box = firstChild(frame, "draw:text-box");
  const held = box ?? (firstChild(frame, "table:table") ? frame : undefined);
  if (held) {
    const elements = held === frame ? childElements(frame, "table:table") : held.children.filter(isElement);
    return outsideParagraph(ctx, () => readBlocks(elements, { ...place, isInQuote: false }, ctx)).filter(hasContent);
  }
  const alt = [firstChild(frame, "svg:desc"), firstChild(frame, "svg:title")].map((element) => (element ? textOf(element).trim() : "")).find((text) => text !== "");
  const pixels = (length: string | undefined) => {
    const size = lengthInPixels(length);
    return size === null ? null : Math.max(1, Math.round(size));
  };
  const attrs: Record<string, JsonValue> = { src: "", alt: alt ?? null, width: pixels(frame.attrs["svg:width"]), height: pixels(frame.attrs["svg:height"]) };
  for (const image of childElements(frame, "draw:image")) {
    const href = image.attrs["xlink:href"] ?? "";
    if (/^https?:/i.test(href)) {
      if (!isExportableImageSrc(href)) continue;
      attrs.src = href;
      return [{ id: ctx.createId(), type: "image", attrs }];
    }
    const path = packagePath(href);
    const bytes = ctx.files.get(path);
    if (!bytes) continue;
    // A stand-in for an embedded object has no extension, and is left out if no browser could show it.
    const mime = pictureMimeOfBytes(bytes) ?? mimeOfExtension(path.slice(path.lastIndexOf(".") + 1));
    if (!mime.startsWith("image/")) continue;
    ctx.pendingImages.push({ attrs, path, bytes, mime });
    return [{ id: ctx.createId(), type: "image", attrs }];
  }
  // What can't be shown is told by its description.
  return alt === undefined ? [] : [textBlock("paragraph", [{ text: alt }], ctx)];
}

/** The formula a frame holds, or null. */
function equationIn(frame: XmlElement, ctx: ReadContext): ReadEquation | null {
  const href = firstChild(frame, "draw:object")?.attrs["xlink:href"];
  // Words in the frame are worth more than the formula.
  if (!href || /^[a-z]+:/i.test(href) || firstChild(frame, "draw:text-box")) return null;
  const path = `${packagePath(href).replace(/\/$/, "")}/content.xml`;
  let equation = ctx.equations.get(path);
  if (equation === undefined) {
    const bytes = ctx.files.get(path);
    const description = firstChild(frame, "svg:desc");
    equation = bytes ? readEquation(bytes, description ? textOf(description) : "") : null;
    ctx.equations.set(path, equation);
  } else if (equation) expand("tex" in equation ? equation.tex.length : equation.text.length, ctx);
  return equation;
}

/** `./Pictures/my%20image.png` names the zip entry `Pictures/my image.png`. */
function packagePath(href: string): string {
  const path = href.replace(/^\.\//, "");
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

// ---- Lists ----

const ownListStyles: ReadonlySet<string> = new Set(Object.values(listStyleNames));

interface ListItem {
  readonly type: "bullet_list" | "ordered_list" | "task_list";
  readonly block: MutableBlock & { children: MutableBlock[] };
  /** The number the item restarts its list at. */
  readonly start: number | undefined;
}

/** Reads a `text:list` into the flow. `styleName` is the outer list's style, which an inner list without its own keeps. */
function readList(flow: Flow, list: XmlElement, outerStyleName: string | undefined, level: number, place: Place, ctx: ReadContext): void {
  const styleName = list.attrs["text:style-name"] || outerStyleName;
  const style = ctx.styles.list(styleName);
  const isOwn = style !== undefined && ownListStyles.has(style.name);
  const label = style?.levels.get(level);
  // An item is one level below its list, and its blocks one below that. Lists nested deeper are read as their content.
  const isTooDeep = place.depth + 2 > MAX_BLOCK_DEPTH;
  const inner: Place = { depth: isTooDeep ? place.depth : place.depth + 2, isInQuote: false };
  const readContent = (element: XmlElement, goingOn?: MutableBlock[]): MutableBlock[] => {
    const content = new Flow(inner, ctx, goingOn);
    let rest: XmlElement[] = [];
    const readRest = () => {
      if (rest.length > 0) readInto(content, rest, inner, ctx);
      rest = [];
    };
    for (const child of element.children) {
      if (typeof child === "string" || child.name === "text:number") continue;
      if (child.name !== "text:list") rest.push(child);
      else {
        readRest();
        readList(content, child, styleName, level + 1, inner, ctx);
      }
    }
    readRest();
    return content.finish();
  };

  const numberKey = `${level} ${styleName ?? ""}`;
  const continuesAnother = list.attrs["text:continue-numbering"] === "true" || list.attrs["text:continue-list"] !== undefined;
  let continued = continuesAnother ? flow.continuedList(style?.name ?? "", isOwn) : null;
  const continuedNumber = continuesAnother ? (ctx.nextNumberByList.get(list.attrs["text:continue-list"] ?? "") ?? ctx.nextNumberByStyle.get(numberKey)) : undefined;

  const items: ListItem[] = [];
  const lastItem = () => items.at(-1)?.block ?? (continued?.children?.at(-1) as ListItem["block"] | undefined);
  let isOnlyHeadings = !isOwn;
  for (const element of childElements(list)) {
    if (element.name !== "text:list-item" && element.name !== "text:list-header") continue;
    const previous = lastItem();
    const isHeader = element.name === "text:list-header";
    if (isHeader && previous) {
      // Without a label of its own, this goes on with the item above.
      readContent(element, previous.children);
      isOnlyHeadings = false;
      continue;
    }
    const content = readContent(element);
    if (content.some((block) => block.type !== "heading")) isOnlyHeadings = false;
    // Programs write a deeper level as an item that holds only a list.
    const isOnlyList = !isOwn && content.length > 0 && content.every((block) => listTypes.has(block.type));
    if (isOnlyList && previous) {
      append(previous.children, content);
      continue;
    }
    // Not so deep that its blocks would pass the limit: they were read for the level the file gives them.
    const levels = isOnlyList && level === 1 ? Math.min(levelsTo(element), Math.floor((MAX_BLOCK_DEPTH - place.depth) / 2) - 1) : 0;
    const host = levels > 0 ? flow.lastItem(levels) : null;
    if (host) {
      // A list that starts at a deeper level right after another belongs to that one's last item.
      append(host.children!, content);
      continued = flow.blocks.at(-1)!;
      continue;
    }
    if (isHeader || isOnlyList || isTooDeep) {
      for (const block of content) flow.push({ block, role: "block" });
      continue;
    }
    items.push(listItem(content, label, isOwn, listNumber(element.attrs["text:start-value"]), ctx));
  }

  // Numbered headings are written as a list of headings.
  if (isOnlyHeadings && items.length > 0) {
    for (const { block } of items) for (const heading of block.children) flow.push({ block: heading, role: "block" });
    return;
  }

  const continuedStart = typeof continued?.attrs?.start === "number" ? continued.attrs.start : 1;
  let next = continued ? continuedStart + continued.children!.length : (continuedNumber ?? label?.start ?? 1);
  let open: MutableBlock | null = continued;
  items.forEach(({ type, block, start }) => {
    const number = start ?? next;
    if (!open || open.type !== type || (type === "ordered_list" && number !== next)) {
      open = { id: ctx.createId(), type, ...(type === "ordered_list" && number !== 1 ? { attrs: { start: number } } : {}), children: [] };
      flow.pushList(open, style?.name ?? "");
    }
    open.children!.push(block);
    next = number + 1;
  });
  ctx.nextNumberByStyle.set(numberKey, next);
  if (list.attrs["xml:id"] !== undefined) ctx.nextNumberByList.set(list.attrs["xml:id"], next);
}

/** How many levels an item passes over before a list with text in it. */
function levelsTo(item: XmlElement): number {
  let levels = 0;
  let held: readonly XmlElement[] = [item];
  while (held.length > 0 && held.every(({ name }) => name === "text:list" || name === "text:list-item")) {
    if (held[0]!.name === "text:list-item") levels++;
    held = childElements(held[0]!);
  }
  return levels - 1;
}

const ownStyleOf = (listType: string): string => listStyleNames[listType === "ordered_list" ? "ordered" : listType === "task_list" ? "task" : "bullet"];

const listTypes: ReadonlySet<string> = new Set(["bullet_list", "ordered_list", "task_list"]);

function listItem(content: MutableBlock[], label: { readonly kind: string; readonly char: string } | undefined, isOwn: boolean, start: number | undefined, ctx: ReadContext): ListItem {
  const children = content.length > 0 ? content : [textBlock("paragraph", [], ctx)];
  const first = children[0]!;
  const isTaskList = label?.kind === "none" && isOwn;
  const isCheckboxBullet = label?.kind === "bullet" && /^[\u2610\u2611\u2612]$/.test(label.char);
  const box = (first.type === "paragraph" || first.type === "heading") && label?.kind !== "ordered" ? leadingCheckbox(first.content ?? []) : undefined;
  if (box || isTaskList || isCheckboxBullet) {
    if (box) first.content = box.rest;
    // The checkbox of an item that starts with another block stands in a paragraph of its own.
    if (isTaskList && box && box.rest.length === 0 && children.length > 1 && !["paragraph", "heading"].includes(children[1]!.type)) children.shift();
    const checked = box ? box.checked : isCheckboxBullet && label.char !== "\u2610";
    return { type: "task_list", block: { id: ctx.createId(), type: "task_item", attrs: { checked }, children }, start: undefined };
  }
  return { type: label?.kind === "ordered" ? "ordered_list" : "bullet_list", block: { id: ctx.createId(), type: "list_item", children }, start };
}

// ---- Tables ----

/** Most columns a table may have. A wider table is refused. */
const maxTableColumns = 100;
/** Most rows a table may have. A longer table is refused. */
const maxTableRows = 10_000;
/** Most cells in all the tables of one document. A document with more is refused. */
const maxTableCells = 100_000;
/** Tables inside cells nest this deep; deeper ones are read as their content. */
const maxTableDepth = 4;

function tableTooLarge(what: string): OdtImportError {
  return new OdtImportError("too_large", `The table is refused: ${what}.`, "Split the table into smaller tables.");
}

function countCell(ctx: ReadContext): void {
  if (++ctx.tableCellCount > maxTableCells) throw tableTooLarge(`the document has more than ${maxTableCells} table cells`);
}

/** Rows or columns with how many times each repeats, in order, whatever groups they are in. */
function tableParts(table: XmlElement, part: "table:table-row" | "table:table-column"): { readonly element: XmlElement; readonly count: number; readonly isHeader: boolean }[] {
  const parts: { element: XmlElement; count: number; isHeader: boolean }[] = [];
  const plural = `${part}s`;
  const header = part === "table:table-row" ? "table:table-header-rows" : "table:table-header-columns";
  const repeated = part === "table:table-row" ? "table:number-rows-repeated" : "table:number-columns-repeated";
  const visit = (parent: XmlElement, isHeader: boolean) => {
    for (const element of childElements(parent)) {
      if (element.name === part) parts.push({ element, count: repeatCount(element, repeated), isHeader });
      else if (element.name === plural || element.name === header || element.name === `${part}-group`) visit(element, isHeader || element.name === header);
    }
  };
  visit(table, false);
  return parts;
}

const repeatCount = (element: XmlElement, attr: string): number => Math.max(listNumber(element.attrs[attr]) ?? 1, 1);

/** How many elements and characters an element holds: what each further copy of it adds. */
function sizeOf(element: XmlElement): number {
  let size = 0;
  const open: XmlElement[] = [element];
  while (open.length > 0) {
    const next = open.pop()!;
    size++;
    for (const child of next.children) {
      if (typeof child === "string") size += child.length;
      else open.push(child);
    }
  }
  return size;
}

type MutableCell = { -readonly [Key in keyof DraftCell]: DraftCell[Key] };

/**
 * Reads a `table:table`: cells that don't line up with the merged cells around them make those smaller, so no two overlap
 * and no text is lost. Fails with `too_large` past maxTableColumns, maxTableRows and maxTableCells.
 */
function readTable(flow: Flow, table: XmlElement, place: Place, ctx: ReadContext): void {
  const rows = tableParts(table, "table:table-row");
  // A row is one level below its table, a cell two and a cell's blocks three.
  if (ctx.tableDepth >= maxTableDepth || place.depth + 3 > MAX_BLOCK_DEPTH) {
    for (const { element } of rows) for (const cell of childElements(element)) readInto(flow, cell.children.filter(isElement), place, ctx);
    return;
  }
  const columnParts = tableParts(table, "table:table-column");
  const total = (parts: readonly { readonly count: number }[]) => parts.reduce((sum, { count }) => sum + count, 0);
  if (total(columnParts) > maxTableColumns) throw tableTooLarge(`it has more than ${maxTableColumns} columns`);
  if (total(rows) > maxTableRows) throw tableTooLarge(`it has more than ${maxTableRows} rows`);
  const cellCount = rows.reduce((sum, { element, count }) => sum + count * childElements(element).reduce((cells, cell) => cells + (cell.name === "table:table-cell" ? repeatCount(cell, "table:number-columns-repeated") : 0), 0), 0);
  if (ctx.tableCellCount + cellCount > maxTableCells) throw tableTooLarge(`the document has more than ${maxTableCells} table cells`);
  const declared = columnParts.flatMap(({ element, count, isHeader }) => new Array<{ width: number | null; header: boolean }>(count).fill({ width: ctx.styles.columnWidth(element.attrs["table:style-name"]), header: isHeader }));
  const caption = flow.takeCaption();

  let columnCount = declared.length;
  const cellsByRow: MutableCell[][] = [];
  const aligns: (Set<string> | undefined)[] = [];
  // Columns whose cells below the header rows are all in the header style: LibreOffice keeps that, but not which columns are headers.
  const isHeadingColumn: (boolean | undefined)[] = [];
  // The cell over each column, while it has rows left to cover.
  const over: (MutableCell | undefined)[] = [];
  const coverEnd: number[] = [];
  let headerRowCount = 0;
  const readCell = (element: XmlElement, column: number, cells: MutableCell[]) => {
    const row = cellsByRow.length;
    const covering = over[column];
    const isCovered = covering !== undefined && coverEnd[column]! > row;
    if (isCovered && element.name === "table:covered-table-cell") return;
    if (isCovered) {
      // The file has a cell where a merged one reaches: the merged one ends before it.
      if (covering.column < column && cells.includes(covering)) covering.colspan = column - covering.column;
      else covering.rowspan = row - (coverEnd[column]! - covering.rowspan);
      for (let index = 0; index < over.length; index++) if (over[index] === covering && (index >= column || !cells.includes(covering))) over[index] = undefined;
    }
    countCell(ctx);
    const children = readBlocks(element.children.filter(isElement), { depth: place.depth + 3, isInQuote: false }, ctx);
    if (children.length === 0) children.push(textBlock("paragraph", [], ctx));
    const colspan = Math.min(repeatCount(element, "table:number-columns-spanned"), (declared.length > column ? declared.length : maxTableColumns) - column);
    const cell: MutableCell = { column, colspan, rowspan: Math.min(repeatCount(element, "table:number-rows-spanned"), maxTableRows), children };
    cells.push(cell);
    columnCount = Math.max(columnCount, column + colspan);
    for (let index = column; index < column + colspan; index++) {
      const above = over[index];
      // A cell from above that reaches into this one ends here too.
      if (above && above !== cell && coverEnd[index]! > row) {
        above.rowspan = row - (coverEnd[index]! - above.rowspan);
        for (let other = 0; other < over.length; other++) if (over[other] === above) over[other] = undefined;
      }
      over[index] = cell;
      coverEnd[index] = row + cell.rowspan;
    }
    const firstParagraph = firstChild(element, "text:p");
    if (row >= headerRowCount) isHeadingColumn[column] = isHeadingColumn[column] !== false && ctx.styles.paragraph(firstParagraph?.attrs["text:style-name"]).isTableHeading;
    const align = colspan === 1 ? alignOf(element, ctx) : null;
    if (align !== null) (aligns[column] ??= new Set()).add(align);
  };

  ctx.tableDepth++;
  for (const { element, count, isHeader } of rows) {
    if (count > 1) expand(sizeOf(element) * (count - 1), ctx);
    for (let copy = 0; copy < count; copy++) {
      if (isHeader && headerRowCount === cellsByRow.length) headerRowCount++;
      const cells: MutableCell[] = [];
      let column = 0;
      for (const cell of childElements(element)) {
        if (cell.name !== "table:table-cell" && cell.name !== "table:covered-table-cell") continue;
        const repeats = repeatCount(cell, "table:number-columns-repeated");
        if (column + repeats > maxTableColumns) throw tableTooLarge(`it has more than ${maxTableColumns} columns`);
        if (repeats > 1) expand(sizeOf(cell) * (repeats - 1), ctx);
        for (let index = 0; index < repeats; index++) readCell(cell, column++, cells);
      }
      columnCount = Math.max(columnCount, column);
      cellsByRow.push(cells);
    }
  }
  ctx.tableDepth--;
  if (columnCount === 0 || cellsByRow.length === 0) {
    // A table with nothing to read leaves its caption as the paragraph it was.
    if (caption) flow.push({ block: caption, role: "block" });
    return;
  }
  // Slots, merged ones too, are what the empty cells below fill; refuse before making any.
  if (columnCount * cellsByRow.length > maxTableCells) throw tableTooLarge(`it has more than ${maxTableCells} cells, counting merged ones`);
  cellsByRow.forEach((cells, row) => {
    for (const cell of cells) cell.rowspan = Math.min(cell.rowspan, cellsByRow.length - row);
  });

  const columns = Array.from({ length: columnCount }, (_, index) => {
    const [align, ...others] = aligns[index] ?? [];
    return { width: declared[index]?.width ?? null, header: declared[index]?.header === true || isHeadingColumn[index] === true, align: align && others.length === 0 ? (align as "left" | "center" | "right") : null };
  });
  const block = tableFromCells({ caption: caption?.content ?? [], columns, headerRowCount, cellsByRow }, ctx.createId, () => countCell(ctx));
  if (caption) caption.id = block.id;
  const name = table.attrs["table:name"];
  if (name !== undefined && !ctx.anchors.has(tableAnchor(name))) ctx.anchors.set(tableAnchor(name), block);
  flow.push({ block, role: "block" });
}

/** How all of a cell's paragraphs are aligned: "" when they differ or don't say, null when it holds only code and lists, which are never aligned. */
function alignOf(cell: XmlElement, ctx: ReadContext): string | null {
  const looks = childElements(cell).flatMap(({ name, attrs }) => (name === "text:p" || name === "text:h" ? [ctx.styles.paragraph(attrs["text:style-name"])] : []));
  const aligns = new Set(looks.filter(({ role }) => role.kind !== "code" && role.kind !== "codeBlock").map(({ align }) => align ?? ""));
  if (aligns.size === 0) return null;
  return aligns.size === 1 ? [...aligns][0]! : "";
}
