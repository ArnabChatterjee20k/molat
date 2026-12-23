import { Parser } from "htmlparser2";
import { DomHandler, isTag, type ChildNode, type Document, type Element } from "domhandler";
import { isMediaType, isSafeMediaSrc, mediaName, mediaSize, mediaTypes, TOGGLE } from "@molat/engine";
import type { AttrSpec, Doc, Inline, JsonValue, Mark, MediaType, Result, SchemaSpec } from "@molat/engine";
import { readSuggestion } from "../block-suggestion.ts";
import { finishDrafts, lacksAttr, maxDepth, ReadFailure, readDoc, tooDeep, type Draft, type ReadOptions } from "../draft.ts";
import { mark, normalizeReadInlines, withExtra, withMarks } from "../inline.ts";
import { markOfElement, readJsonObject } from "../tags.ts";
import { isSafeSrc } from "../url.ts";
import { highlightColor } from "../color.ts";
import { own } from "../own.ts";
import { MarksAhead } from "./marks-ahead.ts";
import { hasText, texOfMath } from "./math.ts";
import { maxTableCells, maxTableColumns, TableBudget, tableDraft, tableTooLarge, type ColumnAlign, type SourceCell, type SourceColumns, type SourceRow } from "../table.ts";
import { append } from "../append.ts";

/**
 * Reads HTML into a document valid for `schema`: HTML from `toHTML` exactly, and HTML pasted from
 * Word, Google Docs, Notion or a web page cleaned up (see SPEC.md §6). Fails with `too_deep` when
 * elements nest more than `maxDepth` levels; never throws.
 */
export function fromHTML(html: string, schema: SchemaSpec, options: ReadOptions = {}): Result<Doc> {
  return readDoc(html, options, () => finishDrafts(readHtmlDrafts(html, schema, undefined, options.readsUnknownByTag, options.maxWork), schema, options));
}

/** With `isNamed`, an id comment beside the HTML says that this package wrote it. */
export function readHtmlDrafts(html: string, schema?: SchemaSpec, budget: TableBudget = new TableBudget(), readsUnknownByTag = false, maxWork = Number.POSITIVE_INFINITY, isNamed = false): Draft[] {
  const work = new WorkBudget(maxWork);
  const dom = parseShallow(html, work);
  const holdsBlocks = elementsHoldingBlocks(dom.children);
  // HTML written by toHTML keeps its whitespace exactly; anything else collapses it like a browser.
  const keepsWhitespace = /\sdata-block-id\s*=/.test(html);
  return new HtmlReader(keepsWhitespace, holdsBlocks, budget, work, schema, readsUnknownByTag, isNamed).blocks(dom.children, []);
}

/** What one read may still cost (see ReadOptions.maxWork). */
class WorkBudget {
  private used = 0;
  private expected = 0;
  private readonly slack: number;
  readonly max: number;

  /** `slack`: how far past `max` still passes. */
  constructor(max: number, slack = 0) {
    this.max = max;
    this.slack = slack;
  }

  /** Counts `amount` more work, failing with `too_large` past the most accepted. */
  spend(amount: number): void {
    this.used += amount;
    this.check(this.used);
  }

  /** Counts work that is sure to be spent later, failing now when there won't be enough for it. */
  expect(amount: number): void {
    this.expected += amount;
    this.check(this.used + this.expected);
  }

  private check(needed: number): void {
    if (needed <= this.max + this.slack) return;
    throw new ReadFailure({ code: "too_large", message: `The HTML takes more than ${this.max} steps to read, counting its elements, attributes, comments and pieces of text.`, fix: "Read it in smaller parts, or raise the maxWork read option.", details: { maxWork: this.max } });
  }
}

/** Whether HTML may be more work than `max`: a guess, made from its tags and the white space in them, that is quick for any input. */
function looksTooMuch(html: string, max: number): boolean {
  let found = 0;
  let isInTag = false;
  for (let i = 0; i < html.length; i++) {
    const unit = html.charCodeAt(i);
    if (unit > 0x3e) continue;
    if (unit === 0x3c) {
      isInTag = true;
      found++;
    } else if (unit === 0x3e) isInTag = false;
    else if (isInTag && (unit <= 0x20 || unit === 0x2f)) found++;
    if (found > max) return true;
  }
  return false;
}

/** Fails with `too_large` when parsing takes more than `work` allows. Counts what `parseShallow` counts, without making the tree, which is most of the time. */
function checkParsingWork(html: string, work: WorkBudget): void {
  // A tag the input ends inside is counted here, but is no element of the tree.
  const budget = new WorkBudget(work.max, 1);
  let open = 0;
  const parser: Parser = new Parser({
    onopentagname: () => {
      budget.spend(1);
      // Nested too deep, which reading it reports.
      if (++open > maxDepth) parser.pause();
    },
    onclosetag: () => void open--,
    onattribute: () => budget.spend(1),
    ontext: () => budget.spend(1),
    oncomment: () => budget.spend(1),
  });
  parser.end(html);
}

/**
 * The HTML parsed into a tree, stopping with `too_deep` as soon as more than `maxDepth` elements
 * are open (the parser's cost per element grows with the number open), and with `too_large` once
 * `work` is used up, before the tree outgrows memory.
 */
function parseShallow(source: string, work: WorkBudget): Document {
  // HTML can't hold a NUL character: LibreOffice ends what it copies with one.
  const html = source.replaceAll("\0", "");
  if (work.max !== Number.POSITIVE_INFINITY && looksTooMuch(html, work.max)) checkParsingWork(html, work);
  const handler = new DomHandler();
  let open = 0;
  const spendOne = (): void => work.spend(1);
  const openTag = handler.onopentag.bind(handler);
  const closeTag = handler.onclosetag.bind(handler);
  const text = handler.ontext.bind(handler);
  const comment = handler.oncomment.bind(handler);
  const marks = work.max === Number.POSITIVE_INFINITY ? undefined : new MarksAhead(ignored);
  handler.onopentag = (name, attribs) => {
    spendOne();
    if (++open > maxDepth) throw tooDeep("The HTML");
    if (marks) work.expect(marks.openElement(name, attribs));
    openTag(name, attribs);
  };
  handler.onclosetag = () => {
    open--;
    marks?.closeElement();
    closeTag();
  };
  handler.ontext = (data) => {
    spendOne();
    text(data);
  };
  handler.oncomment = (data) => {
    spendOne();
    marks?.comment(data);
    comment(data);
  };
  // Attributes are counted as they are read: one tag can hold as many as the whole input.
  new Parser(Object.assign(handler, { onattribute: spendOne })).end(html);
  return handler.root;
}

/**
 * The elements with a block element somewhere inside, found in one pass without recursion.
 * Fails with `too_deep` past `maxDepth`, before any recursive reading starts.
 */
function elementsHoldingBlocks(roots: readonly ChildNode[]): WeakSet<Element> {
  const holds = new WeakSet<Element>();
  const order: { element: Element; parent: Element | undefined }[] = [];
  const stack: { node: ChildNode; parent: Element | undefined; depth: number }[] = roots.map((node) => ({ node, parent: undefined, depth: 1 }));
  while (stack.length) {
    const { node, parent, depth } = stack.pop()!;
    if (depth > maxDepth) throw tooDeep("The HTML");
    if (!isTag(node)) continue;
    order.push({ element: node, parent });
    for (const child of node.children) stack.push({ node: child, parent: node, depth: depth + 1 });
  }
  // Children come after their parents in `order`, so walking it backwards visits children first.
  for (let i = order.length - 1; i >= 0; i--) {
    const { element, parent } = order[i]!;
    if (parent && (isBlockElement(element) || holds.has(element))) holds.add(parent);
  }
  return holds;
}

const ignored = new Set(["head", "style", "script", "title", "meta", "link", "xml", "template", "noscript", "input", "button", "select", "textarea", "svg", "iframe", "object"]);
const transparentBlocks = new Set([
  "html", "body", "div", "section", "article", "main", "header", "footer", "nav", "aside", "figure", "dl", "details",
  "center", "form", "fieldset", "address", "thead", "tbody", "tfoot", "colgroup", "caption",
]);
const textBlocks = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "dt", "dd", "figcaption", "summary", "legend"]);
const blockTags: ReadonlySet<string> = new Set([...transparentBlocks, ...textBlocks, "blockquote", "ul", "ol", "li", "pre", "hr", "table", "tr", "td", "th"]);

function isBlockElement(node: ChildNode): boolean {
  if (!isTag(node)) return false;
  return blockTags.has(node.name) || node.attribs["data-type"] !== undefined;
}

const hasClass = (element: Element, name: string): boolean => (element.attribs.class ?? "").split(/\s+/).includes(name);

/** A block among text (an image, a player, a formula of its own), which splits the line. `asText` is what it reads as beside other text: a link to a file is a block only when it stands alone. */
type Piece = Inline | { block: Draft; asText?: readonly Piece[] };

interface WordListParagraph {
  readonly listId: string;
  readonly level: number;
  readonly isOrdered: boolean;
}

class HtmlReader {
  /** True between Word's `<!--[if !supportLists]-->` and `<!--[endif]-->`: the typed list marker. */
  private inListMarker = false;
  private listMarker = "";
  /** True inside an inline element whose style keeps white space (`white-space: pre-wrap`), as browsers copy part of a line. */
  private isExact = false;
  private readonly exactRuns = new WeakSet<Inline>();
  /** The marks inside elements read so far, by the marks around them and then by their tag: elements written the same share one array. */
  private readonly marksInside = new Map<readonly Mark[], Map<string, readonly Mark[]>>();
  private readonly wordLists = new Map<Draft, WordListParagraph>();

  private readonly keepsWhitespace: boolean;
  private readonly holdsBlocks: WeakSet<Element>;
  private readonly schema: SchemaSpec | undefined;
  private readonly budget: TableBudget;
  private readonly work: WorkBudget;
  private readonly readsUnknownByTag: boolean;
  private readonly isNamed: boolean;
  /** Whether the reader is in the text of a block of unknown type, which is kept as written. */
  private isUnknownText = false;
  /** Whether the reader is inside a `<math>` element that doesn't say its TeX, so one inside it isn't searched again. */
  private isInMath = false;

  constructor(keepsWhitespace: boolean, holdsBlocks: WeakSet<Element>, budget: TableBudget, work: WorkBudget, schema?: SchemaSpec, readsUnknownByTag = false, isNamed = false) {
    this.keepsWhitespace = keepsWhitespace;
    this.holdsBlocks = holdsBlocks;
    this.budget = budget;
    this.work = work;
    this.schema = schema;
    this.readsUnknownByTag = readsUnknownByTag;
    this.isNamed = isNamed;
  }

  blocks(nodes: readonly ChildNode[], marks: readonly Mark[]): Draft[] {
    let drafts: Draft[] = [];
    let pieces: Piece[] = [];
    const flush = (): void => {
      // Whitespace between block elements is layout, not text.
      const isBlank = pieces.every((piece) => "text" in piece && !piece.text.trim());
      if (!isBlank) append(drafts, this.textBlocks("paragraph", undefined, pieces, false));
      pieces = [];
    };
    for (const node of nodes) {
      if (this.isMarkerComment(node)) continue;
      if (isTag(node) && !ignored.has(node.name) && !this.player(node) && (isBlockElement(node) || this.holdsBlocks.has(node))) {
        flush();
        const inner = isBlockElement(node) ? this.element(node, marks) : this.blocks(node.children, this.marksOf(node, marks));
        // Taken over, not copied: nested elements would copy all their blocks once per level.
        if (drafts.length === 0) drafts = inner;
        else append(drafts, inner);
      } else {
        this.inline(node, marks, pieces);
      }
    }
    flush();
    return this.groupWordLists(drafts);
  }

  private isMarkerComment(node: ChildNode): boolean {
    if (node.type !== "comment") return false;
    if (/\[if !supportLists\]/i.test(node.data)) {
      this.inListMarker = true;
      this.listMarker = "";
    } else if (/\[endif\]/i.test(node.data)) {
      this.inListMarker = false;
    }
    return true;
  }

  private element(element: Element, outerMarks: readonly Mark[]): Draft[] {
    const marks = this.marksOf(element, outerMarks);
    const name = element.name;
    const declared = this.typeOf(element);
    // An element that says it is a block without children, but not what that block needs, is read by its tag.
    const type = declared !== undefined && this.lacksRequired(declared, element) ? undefined : declared;
    // A cell written by toHTML says in data-type which of the two cell types it is.
    const isCell = (name === "td" || name === "th") && (type === undefined || type === "table_cell" || type === "table_header");
    let drafts: Draft[];
    if (isCell) drafts = [this.cell(element, marks)];
    else if (type !== undefined && isPictured(type) && this.isAtomHere(type) && name !== "img") return this.picturedElement(type, element, marks);
    else if (type !== undefined && name !== "ul" && name !== "ol") drafts = [this.typedBlock(type, element, marks)];
    else if (name === "figure") return this.figure(element, marks);
    else if (textBlocks.has(name)) drafts = this.textElement(element, marks);
    else if (name === "details" && own(this.schema?.blocks, TOGGLE)?.kind === "container") drafts = this.toggle(element, marks);
    else if (transparentBlocks.has(name)) drafts = this.blocks(element.children, marks);
    else if (name === "blockquote") drafts = [{ type: "blockquote", children: this.blocks(element.children, marks) }];
    else if (name === "ul" || name === "ol") drafts = [this.list(element, marks)];
    else if (name === "li") drafts = [this.listItem(element, marks).draft];
    else if (name === "pre") drafts = [this.codeBlock(element)];
    else if (name === "hr") drafts = [{ type: "horizontal_rule" }];
    else if (name === "table") drafts = [this.table(element, marks)];
    else if (name === "tr") drafts = [this.row(element, marks)];
    else if (name === "td" || name === "th") drafts = [this.cell(element, marks)];
    else drafts = this.blocks(element.children, marks);
    if (drafts.length === 1 && declared === type && (type !== undefined || !transparentBlocks.has(name))) withIdentity(drafts[0]!, element);
    // Text in an element from elsewhere that names a block which can't hold it comes after the block.
    if (type !== undefined && own(this.schema?.blocks, type)?.kind === "atom" && element.attribs["data-block-id"] === undefined && element.attribs["data-rendition"] === undefined) {
      append(drafts, this.blocks(element.children, marks));
    }
    return drafts;
  }

  private typeOf(element: Element): string | undefined {
    const type = blockTypeOf(element, this.schema);
    return type !== undefined && this.readsUnknownByTag && !own(this.schema?.blocks, type) ? undefined : type;
  }

  /** An element that is a video or a sound with an address that may be opened, as its block. What is in it is for browsers without players; without such an address, that is what it is read as. */
  private player(element: Element): Draft | null {
    const type = players.get(element.name);
    return type && this.readsMedia(type, element) ? playerDraft(type, element) : null;
  }

  /** Whether the schema has a block for media of this type; one it doesn't know is kept when toHTML or toMarkdown wrote it with its id, as any other. */
  private readsMedia(type: MediaType, element: Element): boolean {
    const spec = own(this.schema?.blocks, type);
    return spec ? spec.kind === "atom" : (this.isNamed || element.attribs["data-block-id"] !== undefined) && !this.readsUnknownByTag;
  }

  /** Whether a block has no text or children as far as the schema says: an app can have its own block of a built-in name. */
  private isAtomHere(type: string): boolean {
    return (own(this.schema?.blocks, type)?.kind ?? "atom") === "atom";
  }

  /** Whether the element names a known block without children, other than an image or media, and lacks an attr that block requires. */
  private lacksRequired(type: string, element: Element): boolean {
    const spec = own(this.schema?.blocks, type);
    return !isPictured(type) && spec?.kind === "atom" && lacksAttr(readJsonObject(element.attribs["data-attrs"]), spec.attrs);
  }

  /**
   * What a `<figure>` holds: one image (or video, sound or file) with its caption and place, else its blocks in order. A caption the attr can't
   * hold (a list, a link, a mention), or a second one, follows it as blocks. Each child is read once, however deep figures nest.
   */
  private figure(element: Element, marks: readonly Mark[]): Draft[] {
    const at = element.children.findIndex((node) => isTag(node) && node.name === "figcaption");
    const before = this.blocks(at < 0 ? element.children : element.children.slice(0, at), marks);
    const caption = at < 0 ? [] : this.blocks((element.children[at] as Element).children, marks);
    const after = at < 0 ? [] : this.blocks(element.children.slice(at + 1), marks);
    const image = before[0] ?? after[0];
    if (before.length + after.length !== 1 || !image || !isPictured(image.type)) return at < 0 ? before : before.concat(caption, after);
    const align = image.type !== "image" ? undefined : alignOf(parseStyle(element.attribs.style)["text-align"]) ?? /(?:^|[\s-])align-?(left|center|right)(?!\S)/.exec(element.attribs.class ?? "")?.[1];
    if (align) image.attrs = { ...image.attrs, align };
    const text = caption.map((draft) => (draft.content ?? []).map((inline) => ("text" in inline ? inline.text : " ")).join("")).join(" ");
    if (!text.trim() && caption.every(isPlainLine)) return [image];
    if (!caption.every(isPlainLine) || image.attrs?.caption !== undefined) return [image, ...caption];
    image.attrs = { ...image.attrs, caption: text };
    return [image];
  }

  /** What an element around a block of this type (an image, a video, a sound, a file) holds: the block, with what the element says about it, and any other text. */
  private picturedElement(type: string, element: Element, marks: readonly Mark[]): Draft[] {
    const inner = (element.name === "figure" ? this.figure(element, marks) : this.blocks(element.children, marks)).filter((draft) => draft.content === undefined || draft.content.length > 0);
    const image = inner.find((draft) => draft.type === type);
    if (image) {
      const shown = image.attrs?.caption;
      withIdentity(image, element);
      // Another caption in the element's own attrs wins; the one that was shown follows as text.
      if (typeof shown === "string" && shown !== image.attrs?.caption) inner.splice(inner.indexOf(image) + 1, 0, { type: "paragraph", content: [{ text: shown }] });
      return inner;
    }
    const named = withIdentity({ type }, element);
    return lacksAttr(named.attrs, own(this.schema?.blocks, type)?.attrs) ? inner : [named, ...inner];
  }

  /**
   * A block named by `data-type`. Its kind comes from the schema; for a type the schema doesn't know,
   * from the element as toHTML writes it: a text element or one with `data-text` holds text, an
   * empty element without `data-container` is an atom block, anything else a container.
   */
  private typedBlock(type: string, element: Element, marks: readonly Mark[]): Draft {
    const known = own(this.schema?.blocks, type)?.kind;
    // A custom block written with `data-rendition` holds a rendering of its attrs, not content: that is ignored.
    if (element.attribs["data-rendition"] !== undefined && (known === undefined || known === "atom")) return { type };
    const kind = known ?? (textBlocks.has(element.name) || element.attribs["data-text"] !== undefined ? "text" : element.children.length === 0 && element.attribs["data-container"] === undefined ? "atom" : "container");
    const attrs = attrsFromTag(type, element);
    if (kind === "text") {
      const wasUnknownText = this.isUnknownText;
      this.isUnknownText = known === undefined;
      const inlines = this.inlines(element.children, marks);
      this.isUnknownText = wasUnknownText;
      return { type, ...attrs, content: inlines };
    }
    if (kind === "atom") return { type, ...attrs };
    return { type, ...attrs, children: this.blocks(element.children, marks) };
  }

  /** `<details>`: its `<summary>` is the title, wherever it stands; without one, its first block is. None when it is empty. */
  private toggle(element: Element, marks: readonly Mark[]): Draft[] {
    const summary = element.children.find((child): child is Element => isTag(child) && child.name === "summary");
    const body = this.blocks(summary ? element.children.filter((child) => child !== summary) : element.children, marks);
    const title = summary ? this.summary(summary, marks) : [];
    const children = title.length === 0 ? body : [...title, ...body];
    return children.length > 0 || element.attribs["data-block-id"] !== undefined ? [withIdentity({ type: TOGGLE, children }, element)] : [];
  }

  /** A toggle's title: the blocks in it, such as a heading, or its text, kept when it is empty. */
  private summary(element: Element, outerMarks: readonly Mark[]): Draft[] {
    const marks = this.marksOf(element, outerMarks);
    if (this.holdsBlocks.has(element)) {
      const blocks = this.blocks(element.children, marks);
      if (blocks.length > 0) return blocks;
    }
    const titled = this.textBlocks("paragraph", undefined, this.content(element.children, marks).pieces, true);
    withIdentity(titled[0]!, element);
    return titled;
  }

  private textElement(element: Element, marks: readonly Mark[]): Draft[] {
    const heading = /^h([1-6])$/.exec(element.name);
    const type = heading ? "heading" : "paragraph";
    const attrs = heading ? { level: Number(heading[1]) } : undefined;
    const { pieces, marker } = this.content(element.children, marks);
    const drafts = this.textBlocks(type, attrs, pieces, this.keepsWhitespace);
    const { style } = element.attribs;
    const wordList = style === undefined ? null : /mso-list:\s*(l\d+)\s+level(\d+)/i.exec(style);
    if (wordList && drafts[0]) {
      const isOrdered = /^\(?[0-9a-zA-Z]{1,5}[.)]$/.test(marker.replace(/\s/g, ""));
      // Word nests lists 9 levels at most; a deeper level reads as the 9th.
      this.wordLists.set(drafts[0], { listId: wordList[1]!, level: Math.min(Number(wordList[2]), 9), isOrdered });
    }
    return drafts;
  }

  /** Text blocks from inline pieces, split around images and players. Empty blocks are kept only when asked. */
  private textBlocks(type: string, attrs: Draft["attrs"], given: readonly Piece[], keepsEmpty: boolean): Draft[] {
    // Most text has no blocks in it, and is then one block.
    if (!given.some((piece) => "block" in piece)) {
      const content = this.withSpacesRead(given as readonly Inline[]);
      return content.length || keepsEmpty ? [{ type, ...(attrs ? { attrs } : {}), content }] : [];
    }
    const isAlone = type === "paragraph" && given.filter((piece) => !("text" in piece) || piece.text.trim() !== "").length === 1;
    const pieces = isAlone ? given : given.flatMap(asTextPieces);
    const drafts: Draft[] = [];
    let run: Inline[] = [];
    const flush = (): void => {
      const content = this.withSpacesRead(run);
      if (content.length) drafts.push({ type, ...(attrs ? { attrs } : {}), content });
      run = [];
    };
    for (const piece of pieces) {
      if ("block" in piece) {
        flush();
        drafts.push(piece.block);
      } else {
        run.push(piece);
      }
    }
    flush();
    if (!drafts.length && keepsEmpty) drafts.push({ type, ...(attrs ? { attrs } : {}), content: [] });
    return drafts;
  }

  /** What an element's children hold as text, without the blocks among it. */
  private inlines(nodes: readonly ChildNode[], marks: readonly Mark[]): Inline[] {
    const inlines = this.content(nodes, marks).pieces.flatMap(asTextPieces).filter((piece): piece is Inline => !("block" in piece));
    return this.withSpacesRead(inlines);
  }

  /** The text with its white space kept, or collapsed as a browser does. */
  private withSpacesRead(inlines: readonly Inline[]): Inline[] {
    return this.keepsWhitespace ? normalizeReadInlines(inlines) : collapseSpaces(inlines, this.exactRuns);
  }

  /** Inline content of an element's children, plus Word's typed list marker if there was one. */
  private content(nodes: readonly ChildNode[], marks: readonly Mark[]): { pieces: Piece[]; marker: string } {
    const pieces: Piece[] = [];
    this.listMarker = "";
    for (const node of nodes) this.inline(node, marks, pieces);
    return { pieces, marker: this.listMarker };
  }

  private inline(node: ChildNode, marks: readonly Mark[], pieces: Piece[]): void {
    let player: Draft | null;
    if (this.isMarkerComment(node)) return;
    if (node.type === "text") {
      if (this.inListMarker) {
        this.listMarker += node.data;
        return;
      }
      if (this.isExact) {
        const run = withMarks({ text: node.data }, marks);
        this.exactRuns.add(run);
        pieces.push(run);
        return;
      }
      const text = this.keepsWhitespace ? node.data : node.data.replace(/[\s ]+/g, " ");
      if (text) pieces.push(withMarks({ text }, marks));
      return;
    }
    if (!isTag(node) || ignored.has(node.name)) return;
    if (this.inListMarker) {
      node.children.forEach((child) => this.inline(child, marks, pieces));
      return;
    }
    const { name, attribs } = node;
    if (name === "br") {
      if (!isCopyArtifact(node)) pieces.push(withMarks({ type: "hard_break" }, marks));
    } else if (name === "img") {
      const image = imageDraft(node);
      if (image) pieces.push({ block: image });
    } else if ((name === "video" || name === "audio") && (player = this.player(node))) {
      pieces.push({ block: player });
    } else if (attribs["data-atom"]) {
      const attrs = readJsonObject(attribs["data-attrs"]);
      const spec = own(this.schema?.atoms, attribs["data-atom"]);
      // An atom without an attr its type requires is read as its text.
      if (spec ? !this.isUnknownText && lacksAttr(attrs, spec.attrs) : this.readsUnknownByTag) {
        node.children.forEach((child) => this.inline(child, marks, pieces));
        return;
      }
      const atom = withExtra(attrs ? { type: attribs["data-atom"], attrs } : { type: attribs["data-atom"] }, readJsonObject(attribs["data-extra"]));
      pieces.push(withMarks(atom, marks));
    } else if (name === "math" && !this.isInMath) {
      const tex = texOfMath(node);
      if (tex !== null) {
        pieces.push(this.math(tex, attribs.display === "block", marks));
        return;
      }
      this.isInMath = true;
      node.children.forEach((child) => this.inline(child, marks, pieces));
      this.isInMath = false;
    } else if (hasClass(node, "katex-html") && node.prev && isTag(node.prev) && hasClass(node.prev, "katex-mathml") && hasText(node.prev)) {
      // KaTeX draws a formula a second time, for the eye only.
    } else {
      const isDownload = name === "a" && attribs.download !== undefined && this.readsMedia("file_download", node);
      const target: Piece[] = isDownload ? [] : pieces;
      const inner = this.marksOf(node, marks);
      const wasExact = this.isExact;
      const whiteSpace = parseStyle(attribs.style)["white-space"];
      if (whiteSpace !== undefined) this.isExact = /^(pre|pre-wrap|break-spaces)$/.test(whiteSpace);
      node.children.forEach((child) => this.inline(child, inner, target));
      this.isExact = wasExact;
      if (isDownload) {
        const asText = target.flatMap(asTextPieces);
        const file = fileDraft(node, asText);
        if (file) pieces.push({ block: file, asText });
        else append(pieces, asText);
      }
    }
  }

  /** A formula from elsewhere: as a formula where the schema has one, else its TeX as text. */
  private math(tex: string, isBlock: boolean, marks: readonly Mark[]): Piece {
    if (isBlock && (!this.schema || own(this.schema.blocks, "math_block")?.kind === "atom")) return { block: { type: "math_block", attrs: { tex } } };
    return withMarks(!this.schema || own(this.schema.atoms, "math") ? { type: "math", attrs: { tex } } : { text: tex }, marks);
  }

  /** The marks inside an element: its tag's mark, then what its style adds or turns off. */
  private marksOf(element: Element, outer: readonly Mark[]): readonly Mark[] {
    // An element may copy the marks around it, so many short runs under many marks can cost their product.
    this.work.spend(outer.length);
    let inside = this.marksInside.get(outer);
    if (!inside) this.marksInside.set(outer, (inside = new Map()));
    let tag = element.name;
    for (const name in element.attribs) tag += `\0${name}\0${element.attribs[name]}`;
    let marks = inside.get(tag);
    if (!marks) inside.set(tag, (marks = this.marksInsideOf(element, outer)));
    return marks;
  }

  private marksInsideOf(element: Element, outer: readonly Mark[]): Mark[] {
    let marks = [...outer];
    const tagMark = markOfElement(element.name, element.attribs);
    if (tagMark) marks = tagMark.type === "link" ? [...marks.filter((m) => m.type !== "link"), tagMark] : [...marks, tagMark];
    if (element.attribs.style === undefined) return marks;
    const style = parseStyle(element.attribs.style);
    const add = (m: Mark): void => {
      if (!marks.some((existing) => existing.type === m.type)) marks.push(m);
    };
    const remove = (...types: string[]): void => {
      marks = marks.filter((m) => !types.includes(m.type));
    };
    const weight = weightOf(style);
    if (weight === "bold") add(mark("bold"));
    else if (weight === "normal") remove("bold");
    const fontStyle = style["font-style"];
    if (fontStyle && /^(italic|oblique)/.test(fontStyle)) add(mark("italic"));
    else if (fontStyle === "normal") remove("italic");
    const decoration = style["text-decoration-line"] ?? style["text-decoration"];
    if (decoration) {
      if (/\bnone\b/.test(decoration)) remove("underline", "strike");
      // Links are underlined by their style; that underline is not a mark.
      if (/\bunderline\b/.test(decoration) && !marks.some((m) => m.type === "link")) add(mark("underline"));
      if (/\bline-through\b/.test(decoration)) add(mark("strike"));
    }
    const align = style["vertical-align"];
    if (align === "super") add(mark("superscript"));
    else if (align === "sub") add(mark("subscript"));
    else if (align === "baseline") remove("superscript", "subscript");
    // On a block (a shaded cell or paragraph) a background is layout, not a highlight.
    const background = isBlockElement(element) ? undefined : (style["mso-highlight"] ?? style["background-color"] ?? style.background);
    const highlight = background === undefined ? undefined : highlightColor(background);
    if (highlight) {
      remove("highlight");
      marks.push(mark("highlight", { color: highlight }));
    }
    if (/\b(courier|consolas|monaco|menlo|monospace)\b/i.test(style["font-family"] ?? "")) add(mark("code"));
    return marks;
  }

  private list(element: Element, marks: readonly Mark[]): Draft {
    const items: { draft: Draft; checked: boolean | undefined; isTyped?: boolean }[] = [];
    for (const child of element.children) {
      // A block of a type the list doesn't hold, as toHTML writes it: an `<li>` with data-type and an id.
      const childType = isTag(child) && child.name === "li" ? this.typeOf(child) : undefined;
      if (childType !== undefined && !own(this.schema?.blocks, childType)) {
        items.push({ draft: this.element(child as Element, marks)[0]!, checked: undefined, isTyped: true });
        continue;
      }
      if (isTag(child) && child.name === "li") {
        items.push(this.listItem(child, marks));
        continue;
      }
      if (child.type === "text" && !child.data.trim()) continue;
      // Google Docs puts nested lists directly in the list, not in an item: they belong to the item
      // before, unless that is a block of unknown type, which is kept as it was written.
      const nested = this.blocks([child], marks);
      if (!nested.length) continue;
      const last = items[items.length - 1];
      if (last && !last.isTyped) append(last.draft.children!, nested);
      else items.push({ draft: { type: "list_item", children: nested }, checked: undefined });
    }
    const isTask = element.attribs["data-type"] === "task_list" || items.some((item) => item.checked !== undefined);
    if (isTask) {
      return { type: "task_list", children: items.map(({ draft, checked, isTyped }) => (isTyped ? draft : { ...draft, type: "task_item", attrs: { ...draft.attrs, checked: checked ?? false } })) };
    }
    const draft: Draft = { type: element.name === "ol" ? "ordered_list" : "bullet_list", children: items.map((item) => item.draft) };
    const start = Number(element.attribs.start);
    if (element.name === "ol" && Number.isInteger(start) && start !== 1) draft.attrs = { start };
    return draft;
  }

  private listItem(element: Element, marks: readonly Mark[]): { draft: Draft; checked: boolean | undefined } {
    const draft = withIdentity({ type: "list_item", children: this.blocks(element.children, marks) }, element);
    return { draft, checked: checkedState(element) };
  }

  private codeBlock(element: Element): Draft {
    const language = codeLanguage(element);
    // A newline right after <pre> is not part of the content.
    const text = codeText(element.children).replace(/^\n/, "");
    const draft: Draft = { type: "code_block", content: text ? [{ text }] : [] };
    if (language) draft.attrs = { language };
    return draft;
  }

  /**
   * A table written by toHTML (it has an id) is read as it is written: rows, cells, `<col>`s and
   * the caption in order, nothing added. Any other table is read as a browser lays it out, into a
   * rectangular grid (see tableDraft).
   */
  private table(element: Element, marks: readonly Mark[]): Draft {
    countTableParts(element.children);
    return element.attribs["data-block-id"] === undefined ? this.foreignTable(element, marks) : this.ownTable(element, marks);
  }

  private ownTable(element: Element, marks: readonly Mark[]): Draft {
    const children: Draft[] = [];
    let columns = 0;
    const collect = (nodes: readonly ChildNode[], isHead: boolean): void => {
      for (const node of nodes) {
        if (!isTag(node)) continue;
        if (node.name === "tr") {
          const row = this.element(node, marks)[0]!;
          if (isHead) row.attrs = { ...row.attrs, header: true };
          children.push(row);
        } else if (node.name === "caption") {
          children.push(withIdentity({ type: "table_caption", content: this.inlines(node.children, marks) }, node));
        } else if (node.name === "col") {
          if (++columns > maxTableColumns) throw tableTooLarge();
          children.push(withIdentity({ type: "table_column", ...columnAttrs(node) }, node));
        } else if (node.name === "thead" || node.name === "tbody" || node.name === "tfoot" || node.name === "colgroup") {
          collect(node.children, isHead || node.name === "thead");
        }
      }
    };
    collect(element.children, false);
    return { type: "table", children };
  }

  private foreignTable(element: Element, marks: readonly Mark[]): Draft {
    const rows: SourceRow[] = [];
    const columns: SourceColumns[] = [];
    let caption: Draft | undefined;
    const collect = (nodes: readonly ChildNode[], isHead: boolean): void => {
      for (const node of nodes) {
        if (!isTag(node)) continue;
        if (node.name === "tr") {
          const cells: SourceCell[] = [];
          for (const child of node.children) {
            if (!isTag(child) || (child.name !== "td" && child.name !== "th")) continue;
            cells.push(this.sourceCell(child, marks));
          }
          rows.push({ isHeader: isHead || saysHeader(node), cells });
        } else if (node.name === "caption") {
          const inlines = caption ? [] : this.inlines(node.children, marks);
          if (inlines.length) caption = { type: "table_caption", content: inlines };
        } else if (node.name === "col") {
          if (columns.length < maxTableColumns) columns.push(columnRun(node));
        } else if (node.name === "colgroup" && !node.children.some((child) => isTag(child) && child.name === "col")) {
          // A <colgroup> without <col>s stands for its `span` columns itself (LibreOffice writes its widths this way).
          if (columns.length < maxTableColumns) columns.push(columnRun(node));
        } else if (node.name === "thead" || node.name === "tbody" || node.name === "tfoot" || node.name === "colgroup") {
          collect(node.children, isHead || node.name === "thead");
        }
      }
    };
    collect(element.children, false);
    return tableDraft(rows, columns, caption, this.budget) ?? { type: "table", children: [] };
  }

  private sourceCell(element: Element, marks: readonly Mark[]): SourceCell {
    const rowspan = spanOf(element.attribs.rowspan);
    const style = parseStyle(element.attribs.style);
    const align = alignOf(element.attribs.align ?? style["text-align"]);
    // Google Sheets sets a cell's bold on the cell itself, not on its text.
    const weight = weightOf(style);
    const cellMarks = weight === undefined ? marks : [...marks.filter((m) => m.type !== "bold"), ...(weight === "bold" ? [mark("bold")] : [])];
    const base = { isHeaderCell: element.name === "th", colspan: spanOf(element.attribs.colspan), rowspan: element.attribs.rowspan?.trim() === "0" ? maxSpan : rowspan, children: this.blocks(element.children, cellMarks) };
    return align ? { ...base, align } : base;
  }

  private row(element: Element, marks: readonly Mark[]): Draft {
    const cells = element.children.filter((child): child is Element => isTag(child) && (child.name === "td" || child.name === "th"));
    return { type: "table_row", children: cells.map((cell) => this.element(cell, marks)[0]!) };
  }

  private cell(element: Element, marks: readonly Mark[]): Draft {
    const children = this.blocks(element.children, marks);
    const declared = element.attribs["data-type"];
    const type = declared === "table_cell" || declared === "table_header" ? declared : element.name === "th" ? "table_header" : "table_cell";
    const draft: Draft = { type, children: children.length ? children : [{ type: "paragraph", content: [] }] };
    const attrs: Record<string, JsonValue> = {};
    for (const key of ["colspan", "rowspan"] as const) {
      const value = element.attribs[key];
      if (value !== undefined && /^\d{1,15}$/.test(value.trim()) && Number(value) >= 1) attrs[key] = Number(value);
    }
    if (Object.keys(attrs).length) draft.attrs = attrs;
    return draft;
  }

  /** Turns runs of Word list paragraphs (`mso-list:l0 level2`) into nested lists. */
  private groupWordLists(drafts: Draft[]): Draft[] {
    if (this.wordLists.size === 0) return drafts;
    const result: Draft[] = [];
    let open: { info: WordListParagraph; list: Draft }[] = [];
    for (const draft of drafts) {
      const info = this.wordLists.get(draft);
      if (!info) {
        open = [];
        result.push(draft);
        continue;
      }
      const item: Draft = { type: "list_item", children: [draft] };
      while (open.length && open[open.length - 1]!.info.level > info.level) open.pop();
      const top = open[open.length - 1];
      if (top && top.info.level === info.level && top.info.isOrdered === info.isOrdered && top.info.listId === info.listId) {
        top.list.children!.push(item);
        continue;
      }
      if (top && top.info.level === info.level) open.pop();
      const list: Draft = { type: info.isOrdered ? "ordered_list" : "bullet_list", children: [item] };
      const parent = open[open.length - 1];
      if (parent) parent.list.children![parent.list.children!.length - 1]!.children!.push(list);
      else result.push(list);
      open.push({ info, list });
    }
    return result;
  }
}

/** Whether a style makes text bold or takes bold off; undefined when it says neither. */
function weightOf(style: Readonly<Record<string, string | undefined>>): "bold" | "normal" | undefined {
  const weight = style["font-weight"] ?? "";
  if (/^(bold|bolder|[6-9]00)$/.test(weight)) return "bold";
  return /^(normal|lighter|[1-5]00)$/.test(weight) ? "normal" : undefined;
}

/**
 * The block type an element's `data-type` names, if it is one to read. A type the schema doesn't
 * know counts only on an element with an id, as toHTML writes it: other editors use data-type for
 * their own names, and such an element is read by its tag.
 */
function blockTypeOf(element: Element, schema: SchemaSpec | undefined): string | undefined {
  const type = element.attribs["data-type"];
  return type !== undefined && (own(schema?.blocks, type) || element.attribs["data-block-id"] !== undefined) ? type : undefined;
}

/** The draft with the id, data-attrs and data-extra its element carries (HTML written by toHTML). */
function withIdentity(draft: Draft, element: Element): Draft {
  const id = element.attribs["data-block-id"];
  const attrs = readJsonObject(element.attribs["data-attrs"]);
  const extra = readJsonObject(element.attribs["data-extra"]);
  const suggestion = readSuggestion(element.attribs["data-block-suggestion"]);
  if (id) draft.idPath = [id];
  if (suggestion) draft.suggestion = suggestion;
  if (attrs) draft.attrs = { ...draft.attrs, ...attrs };
  if (extra) draft.extra = extra;
  return draft;
}

/**
 * The attrs a block named by `data-type` has in its tags, as the editor's own copy writes them: a
 * heading's level, a code block's language, a task's check, and an image's address.
 */
function attrsFromTag(type: string, element: Element): { attrs?: Record<string, JsonValue> } {
  if (type === "heading") {
    const level = /^h([1-6])$/.exec(element.name)?.[1];
    return level ? { attrs: { level: Number(level) } } : {};
  }
  if (type === "code_block") {
    const language = codeLanguage(element);
    return language ? { attrs: { language } } : {};
  }
  if (type === "task_item") {
    const checked = checkedState(element);
    return checked === undefined ? {} : { attrs: { checked } };
  }
  const attrs = type === "image" ? imageDraft(element)?.attrs : undefined;
  return attrs ? { attrs } : {};
}

/** Inlines as the text of a caption, which has no formatting. */
/** Whether a block is a paragraph that plain text can stand for: no links, and nothing inline but line breaks. */
function isPlainLine({ type, content = [] }: Draft): boolean {
  return type === "paragraph" && content.every((inline) => ("text" in inline || inline.type === "hard_break") && !inline.marks?.some((mark) => mark.type === "link"));
}

/** Whether a `<br>` is one a browser adds to what it copies, which is no line break of the text. */
function isCopyArtifact(br: Element): boolean {
  return br.attribs.class === "Apple-interchange-newline";
}

function codeLanguage(pre: Element): string | undefined {
  const code = pre.children.find((child): child is Element => isTag(child) && child.name === "code");
  const classes = `${pre.attribs.class ?? ""} ${code?.attribs.class ?? ""}`;
  return pre.attribs["data-language"] ?? code?.attribs["data-language"] ?? /\b(?:language|lang)-([^\s]+)/.exec(classes)?.[1];
}

function imageDraft(element: Element): Draft | null {
  const src = element.attribs.src;
  // Google Docs draws task checkboxes as images.
  if (!src || !isSafeSrc(src) || element.attribs["aria-roledescription"] === "checkbox") return null;
  const attrs: Record<string, JsonValue> = { src };
  for (const key of ["alt", "title"] as const) {
    if (element.attribs[key]) attrs[key] = element.attribs[key];
  }
  for (const key of ["width", "height"] as const) {
    const size = element.attribs[key];
    if (size) attrs[key] = /^\d+$/.test(size) ? Number(size) : size;
  }
  return withIdentity({ type: "image", attrs }, element);
}

/** Whether a block shows what its element points at, with a caption: an image, a video, a sound or a file. */
function isPictured(type: string): boolean {
  return type === "image" || isMediaType(type);
}

function asTextPieces(piece: Piece): readonly Piece[] {
  return "block" in piece && piece.asText ? piece.asText : [piece];
}

/** The block each player element is. */
const players: ReadonlyMap<string, MediaType> = new Map([["video", "video_player"], ["audio", "audio_player"]]);

/** A `<video>` or `<audio>` as its block: its own address, or the first of its `<source>`s that may be opened. */
function playerDraft(type: MediaType, element: Element): Draft | null {
  const sources = [element, ...element.children.filter((child): child is Element => isTag(child) && child.name === "source")];
  const src = sources.map((source) => source.attribs.src).find((address) => address !== undefined && address !== "" && isSafeMediaSrc(address));
  if (src === undefined) return null;
  const { title } = element.attribs;
  return withIdentity({ type, attrs: title ? { src, name: title } : { src } }, element);
}

/**
 * An `<a download>` as a file, when a file shows all that is in it: its name (with its size) or nothing. A bare `download`
 * is named by its text. Null for one that holds other words, a picture or anything else, which stays a link.
 */
function fileDraft(element: Element, inner: readonly Piece[]): Draft | null {
  const { href, download } = element.attribs;
  if (!href || !isSafeMediaSrc(href) || !inner.every((piece) => "text" in piece)) return null;
  const file = withIdentity({ type: "file_download", attrs: download ? { src: href, name: download } : { src: href } }, element);
  const text = inner.map((piece) => ("text" in piece ? piece.text : "")).join("").replace(/\s+/g, " ").trim();
  const name = mediaName(file.attrs) || mediaTypes.file_download;
  if (text === "" || text === name || text === `${name} ${mediaSize(file.attrs)}`) return file;
  if (download || mediaName({ name: text }) !== text) return null;
  file.attrs = { ...file.attrs, name: text };
  return file;
}

/** Checked state of a task list item, from any of the forms editors write; undefined when not a task. */
function checkedState(li: Element): boolean | undefined {
  const flag = li.attribs["data-checked"] ?? (li.attribs.role === "checkbox" ? li.attribs["aria-checked"] : undefined);
  if (flag !== undefined) return flag === "true";
  const find = (nodes: readonly ChildNode[]): boolean | undefined => {
    for (const node of nodes) {
      if (!isTag(node) || node.name === "ul" || node.name === "ol") continue;
      if (node.name === "input" && node.attribs.type?.toLowerCase() === "checkbox") return node.attribs.checked !== undefined;
      const classes = ` ${node.attribs.class ?? ""} `;
      if (/ checkbox /.test(classes)) return / checkbox-on /.test(classes);
      const inner = find(node.children);
      if (inner !== undefined) return inner;
    }
    return undefined;
  };
  return find(li.children);
}

function codeText(nodes: readonly ChildNode[]): string {
  return nodes
    .map((node) => {
      if (node.type === "text") return node.data;
      if (!isTag(node)) return "";
      if (node.name === "br") return isCopyArtifact(node) ? "" : "\n";
      return codeText(node.children);
    })
    .join("");
}

function parseStyle(style: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (style === undefined) return result;
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon < 0) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).replace(/!important/i, "").trim();
    if (property && value) result[property] = value.toLowerCase().startsWith("#") || /^[a-z-]+$/i.test(value) ? value.toLowerCase() : value;
  }
  return result;
}

/** Collapses spaces as a browser would: no double spaces, none at the edges or next to a line break. Runs in `exact` stay as they are. */
function collapseSpaces(inlines: readonly Inline[], exact: WeakSet<Inline>): Inline[] {
  const result: Inline[] = [];
  let afterSpace = true;
  for (const inline of inlines) {
    if (!("text" in inline)) {
      if (inline.type === "hard_break") trimEnd(result, exact);
      result.push(inline);
      afterSpace = inline.type === "hard_break";
      continue;
    }
    if (exact.has(inline)) {
      result.push(inline);
      afterSpace = false;
      continue;
    }
    let text = inline.text;
    if (afterSpace && text.startsWith(" ")) text = text.slice(1);
    if (!text) continue;
    result.push(text === inline.text ? inline : { ...inline, text });
    afterSpace = text.endsWith(" ");
  }
  trimEnd(result, exact);
  while (result.length && "type" in result[result.length - 1]! && (result[result.length - 1] as { type: string }).type === "hard_break") {
    result.pop();
    trimEnd(result, exact);
  }
  return normalizeReadInlines(result);
}

function trimEnd(inlines: Inline[], exact: WeakSet<Inline>): void {
  const last = inlines[inlines.length - 1];
  if (!last || !("text" in last) || exact.has(last)) return;
  if (!last.text.endsWith(" ")) return;
  const text = last.text.slice(0, -1);
  if (text) inlines[inlines.length - 1] = { ...last, text };
  else inlines.pop();
}

/** The largest span a cell may ask for; a table is a few thousand cells at most, so it only has to be larger than that. */
const maxSpan = 1_000_000_000;

/** A `colspan` or `rowspan` as a browser reads it: a whole number from 1, else 1. */
function spanOf(value: string | undefined): number {
  return value !== undefined && /^\s*\d{1,15}\s*$/.test(value) ? Math.min(Math.max(Number(value), 1), maxSpan) : 1;
}

function alignOf(value: string | undefined): ColumnAlign | undefined {
  const align = value?.trim().toLowerCase();
  return align === "left" || align === "center" || align === "right" ? align : undefined;
}

/** A width in pixels from an attribute (`120`) or a style (`width: 120px`); other units are not read. */
function widthOf(element: Element): number | undefined {
  const width = /^\s*(\d{1,9}(?:\.\d{1,6})?)\s*(?:px)?\s*$/i.exec(element.attribs.width ?? parseStyle(element.attribs.style).width ?? "");
  return width ? Number(width[1]) : undefined;
}

/** The attrs a `<col>` written by toHTML carries natively: `width` and `align`. */
function columnAttrs(element: Element): { attrs?: Record<string, JsonValue> } {
  const attrs: Record<string, JsonValue> = {};
  const width = widthOf(element);
  const align = alignOf(element.attribs.align);
  if (width !== undefined) attrs.width = width;
  if (align) attrs.align = align;
  return Object.keys(attrs).length ? { attrs } : {};
}

/** Whether a `<tr>` or `<col>` says in its attrs that it is a header, as the editor's own copy does. */
function saysHeader(element: Element): boolean {
  return own(readJsonObject(element.attribs["data-attrs"]), "header") === true;
}

/** What a `<col>` (or a `<colgroup>` without `<col>`s) says about the columns it covers. */
function columnRun(element: Element): SourceColumns {
  const width = widthOf(element);
  const align = alignOf(element.attribs.align ?? parseStyle(element.attribs.style)["text-align"]);
  const run: { span: number; width?: number; align?: ColumnAlign; isHeader?: boolean } = { span: Math.min(spanOf(element.attribs.span), maxTableColumns) };
  if (width !== undefined) run.width = width;
  if (align) run.align = align;
  if (saysHeader(element)) run.isHeader = true;
  return run;
}

/**
 * Fails with `too_large` when a table has more rows or cells than `maxTableCells`, counted before
 * any cell is read, so a table of countless cells costs no more than a walk over its rows.
 */
function countTableParts(nodes: readonly ChildNode[]): void {
  let count = 0;
  const pending: (readonly ChildNode[])[] = [nodes];
  while (pending.length) {
    for (const node of pending.pop()!) {
      if (!isTag(node)) continue;
      if (node.name === "tr") {
        count++;
        for (const child of node.children) if (isTag(child) && (child.name === "td" || child.name === "th")) count++;
        if (count > maxTableCells) throw tableTooLarge();
      } else if (node.name === "thead" || node.name === "tbody" || node.name === "tfoot") {
        pending.push(node.children);
      }
    }
  }
}
