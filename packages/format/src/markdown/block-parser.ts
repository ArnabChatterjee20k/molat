// The block phase of reading Markdown (CommonMark §4–5, plus GFM tables): one pass over the lines,
// keeping the open blocks as a path from the document down. Each line is matched against the open
// containers, may start new blocks, and is then added to the deepest open block. Every step looks
// at the current line only (a definition's title is the one thing that spans lines, and its scan
// resumes where it stopped), so the phase is linear in the text.
//
// Structure adapted from commonmark.js (lib/blocks.js, BSD-2-Clause, Copyright (c) 2014 John
// MacFarlane); see packages/format/NOTICE.md.
import type { CalloutTone } from "@molat/engine";
import { maxDepth, tooDeep } from "../draft.ts";
import { isAsciiPunctuation, unescapeString } from "./character-references.ts";
import { mathBlockOpening, endsMathSearch } from "./math-span.ts";
import type { ColumnAlignment } from "./syntax.ts";

type BlockKind = "document" | "blockquote" | "list" | "item" | "paragraph" | "heading" | "thematicBreak" | "fencedCode" | "indentedCode" | "html" | "table" | "math";

/** A link reference definition: its normalized label, destination and title, escapes read. */
export interface Definition {
  label: string;
  /** The label as it was written. */
  writtenLabel: string;
  url: string;
  title: string | null;
}

/** Where the inlines of a text look up the definition of a normalized label. */
export interface LinkDefinitions {
  get(label: string): Definition | undefined;
  /** 0 when no label has a definition, so none needs to be looked up. */
  readonly size: number;
}

interface ListMarker {
  isOrdered: boolean;
  /** `-`, `+` or `*` for a bullet; `.` or `)` for an ordered list. */
  marker: number;
  start: number;
  /** Columns before the marker, from the container's content. */
  markerOffset: number;
  /** Columns from the marker to the item's content. */
  padding: number;
}

/** Where reading definitions at the start of a paragraph got to. */
interface DefinitionProgress {
  /** Where the definitions read so far end, in the paragraph's text. */
  end: number;
  /** Set once something other than a definition starts at `end`: no more can follow. */
  isDone: boolean;
}

/** What a block that holds no lines has in their place. */
const none: readonly never[] = Object.freeze([]);

export class Block {
  readonly kind: BlockKind;
  parent: Block | null;
  /**
   * The open child, if any. A child that closes is handed to the parser's `onClose` and its node
   * kept in `nodes`; the block itself is dropped, so a long document keeps only its open path.
   */
  lastChild: Block | null = null;
  /** How many children this block has had. */
  childCount = 0;
  /** What `onClose` made of the children that closed, in order. */
  readonly nodes: unknown[] = [];
  /** Where the last child that closed ends (its lastContentLine), or -1. */
  lastChildEnd = -1;
  /** Whether a blank line separates two of the children: makes a list loose. */
  hasGap = false;
  /** A task item's state; null for any other item. */
  checked: boolean | null = null;
  /** The tone a quote's first line named, which makes it a callout. */
  callout?: CalloutTone;
  isOpen = true;
  readonly startLine: number;
  /** The last line that held something of this block; blank lines between blocks are not counted. */
  lastContentLine: number;
  /** Paragraph, code and HTML lines; a shared empty, frozen list for other blocks. */
  readonly lines: string[];
  /** A heading's level; an HTML block's start condition (1–7). */
  level = 0;
  /** A heading's inline text. */
  text = "";
  list?: ListMarker;
  /** A fenced code block's fence. */
  fence?: { char: number; length: number; offset: number };
  info = "";
  isTight = true;
  /** A table's column alignments and rows of cell text, header first. */
  table?: { align: ColumnAlignment[]; rows: string[][] };
  definitions?: DefinitionProgress;

  constructor(kind: BlockKind, parent: Block | null, line: number) {
    this.kind = kind;
    this.parent = parent;
    this.lines = kind === "paragraph" || kind === "fencedCode" || kind === "indentedCode" || kind === "html" || kind === "math" ? [] : (none as unknown as string[]);
    this.startLine = line;
    this.lastContentLine = line;
  }
}

const isSpaceOrTab = (code: number): boolean => code === 32 || code === 9;
const isLineEnd = (code: number): boolean => code === 10 || code === 13 || Number.isNaN(code);

/** What can be the last block that receives a line as it is: code, HTML and TeX. */
const acceptsLines = (kind: BlockKind): boolean => kind === "fencedCode" || kind === "indentedCode" || kind === "html" || kind === "math";

function canContain(parent: BlockKind, child: BlockKind): boolean {
  if (parent === "document" || parent === "blockquote" || parent === "item") return child !== "item";
  if (parent === "list") return child === "item";
  return false;
}

/** Tag names that start an HTML block of type 6. */
const blockTagNames = new Set([
  "address", "article", "aside", "base", "basefont", "blockquote", "body", "caption", "center", "col", "colgroup", "dd", "details", "dialog", "dir", "div", "dl", "dt",
  "fieldset", "figcaption", "figure", "footer", "form", "frame", "frameset", "h1", "h2", "h3", "h4", "h5", "h6", "head", "header", "hr", "html", "iframe", "legend",
  "li", "link", "main", "menu", "menuitem", "nav", "noframes", "ol", "optgroup", "option", "p", "param", "search", "section", "summary", "table", "tbody", "td",
  "tfoot", "th", "thead", "title", "tr", "track", "ul",
]);

const rawTextTagNames = ["pre", "script", "style", "textarea"];

/** The closers of HTML blocks of types 1–5. */
const htmlBlockEnds: readonly (RegExp | string)[] = [/<\/(?:pre|script|style|textarea)>/i, "-->", "?>", ">", "]]>"];

/**
 * Where an open or closing tag (CommonMark's grammar, on one line) that starts at `line[at]` ends,
 * or -1. Used for HTML blocks of type 7, which hold a whole tag on their first line.
 */
function tagEnd(line: string, at: number): number {
  let i = at + 1;
  const isClosing = line.charCodeAt(i) === 47;
  if (isClosing) i++;
  if (!isAsciiLetter(line.charCodeAt(i))) return -1;
  while (isTagNameChar(line.charCodeAt(i))) i++;
  if (isClosing) {
    while (isSpaceOrTab(line.charCodeAt(i))) i++;
    return line.charCodeAt(i) === 62 ? i + 1 : -1;
  }
  for (;;) {
    const spaceStart = i;
    while (isSpaceOrTab(line.charCodeAt(i))) i++;
    const code = line.charCodeAt(i);
    if (code === 62) return i + 1;
    if (code === 47) return line.charCodeAt(i + 1) === 62 ? i + 2 : -1;
    if (i === spaceStart || !isAttributeNameStart(code)) return -1;
    i++;
    while (isAttributeNameChar(line.charCodeAt(i))) i++;
    let j = i;
    while (isSpaceOrTab(line.charCodeAt(j))) j++;
    if (line.charCodeAt(j) !== 61 /* = */) continue;
    j++;
    while (isSpaceOrTab(line.charCodeAt(j))) j++;
    const quote = line.charCodeAt(j);
    if (quote === 34 || quote === 39) {
      const close = line.indexOf(quote === 34 ? '"' : "'", j + 1);
      if (close === -1) return -1;
      i = close + 1;
    } else {
      const start = j;
      while (j < line.length && !isUnquotedValueStop(line.charCodeAt(j))) j++;
      if (j === start) return -1;
      i = j;
    }
  }
}

export const isAsciiLetter = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
export const isTagNameChar = (code: number): boolean => isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45;
export const isAttributeNameStart = (code: number): boolean => isAsciiLetter(code) || code === 95 || code === 58;
export const isAttributeNameChar = (code: number): boolean => isAttributeNameStart(code) || (code >= 48 && code <= 57) || code === 46 || code === 45;
export const isUnquotedValueStop = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 34 || code === 39 || code === 61 || code === 60 || code === 62 || code === 96;

/** The start condition (1–7) of the HTML block `line` starts at `at`, or 0. */
function htmlBlockStart(line: string, at: number, mayBeType7: boolean): number {
  if (line.charCodeAt(at) !== 60) return 0;
  const next = line.charCodeAt(at + 1);
  if (next === 33 /* ! */) {
    if (line.startsWith("<!--", at)) return 2;
    if (line.startsWith("<![CDATA[", at)) return 5;
    if (isAsciiLetter(line.charCodeAt(at + 2))) return 4;
    return 0;
  }
  if (next === 63 /* ? */) return 3;
  const isClosing = next === 47;
  const nameStart = at + (isClosing ? 2 : 1);
  let nameEnd = nameStart;
  while (isAsciiLetter(line.charCodeAt(nameEnd)) || (nameEnd > nameStart && line.charCodeAt(nameEnd) >= 48 && line.charCodeAt(nameEnd) <= 57)) nameEnd++;
  const name = line.slice(nameStart, nameEnd).toLowerCase();
  const after = line.charCodeAt(nameEnd);
  if (!isClosing && rawTextTagNames.includes(name) && (isSpaceOrTab(after) || after === 62 || isLineEnd(after))) return 1;
  if (blockTagNames.has(name) && (isSpaceOrTab(after) || isLineEnd(after) || after === 62 || (after === 47 && line.charCodeAt(nameEnd + 1) === 62))) return 6;
  if (!mayBeType7) return 0;
  const end = tagEnd(line, at);
  if (end === -1) return 0;
  if (!isClosing && rawTextTagNames.includes(line.slice(nameStart, end).match(/^[A-Za-z][A-Za-z0-9-]*/)![0].toLowerCase())) return 0;
  for (let i = end; i < line.length; i++) if (!isSpaceOrTab(line.charCodeAt(i))) return 0;
  return 7;
}

/** A label normalized for matching: case folded, inner whitespace collapsed, trimmed. */
export function normalizeLabel(label: string): string {
  return label.trim().replace(/[ \t\r\n]+/g, " ").toLowerCase().toUpperCase();
}

/** The most parentheses a link destination may nest (CommonMark lets readers set this). */
export const maxDestinationParens = 32;

/**
 * Where a link destination that starts at `text[at]` ends and what it says, or null. `<…>` form on
 * one line, or a run without spaces or controls whose parentheses balance.
 */
export function readDestination(text: string, at: number): { end: number; url: string } | null {
  if (text.charCodeAt(at) === 60 /* < */) {
    for (let i = at + 1; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 92 && isAsciiPunctuation(text.charCodeAt(i + 1))) i++;
      else if (code === 62) return { end: i + 1, url: unescapeString(text.slice(at + 1, i)) };
      else if (code === 60 || code === 10 || code === 13) return null;
    }
    return null;
  }
  let depth = 0;
  let i = at;
  for (; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 92 && isAsciiPunctuation(text.charCodeAt(i + 1))) i++;
    else if (code === 40) {
      if (++depth > maxDestinationParens) return null;
    } else if (code === 41) {
      if (depth === 0) break;
      depth--;
    } else if (code <= 32 || code === 127) break;
  }
  if (i === at || depth !== 0) return null;
  return { end: i, url: unescapeString(text.slice(at, i)) };
}

/**
 * Scans a link title's body from `from` for its closer: the index of the closer, -1 when a
 * character the title may not hold comes first (`(` in a parenthesized title), or -2 when the text
 * ends first.
 */
export function scanTitle(text: string, from: number, closer: number): number {
  for (let i = from; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 92 && isAsciiPunctuation(text.charCodeAt(i + 1))) i++;
    else if (code === closer) return i;
    else if (closer === 41 && code === 40) return -1;
  }
  return -2;
}

/** The closer of a title opened by `code`, or 0. */
export const titleCloser = (code: number): number => (code === 34 ? 34 : code === 39 ? 39 : code === 40 ? 41 : 0);

/**
 * Reads link reference definitions from the start of a paragraph's text, continuing from where
 * `progress` stopped. The text read so far is final: callers read when the paragraph ends or when
 * a setext underline needs to know what is left, and a paragraph that goes on after that holds the
 * underline, which no definition can take in.
 */
function readDefinitions(text: string, progress: DefinitionProgress, found: Definition[]): void {
  while (!progress.isDone && progress.end < text.length) {
    // A definition read at the end of the text ends without the line ending that later lines brought.
    if (text.charCodeAt(progress.end) === 10) progress.end++;
    const definition = readDefinition(text, progress.end);
    if (!definition) {
      progress.isDone = true;
      return;
    }
    found.push({ label: definition.label, writtenLabel: definition.writtenLabel, url: definition.url, title: definition.title });
    progress.end = definition.end;
  }
}

/** Skips spaces and tabs from `at`, then at most one line ending and the spaces and tabs after it. */
function skipSpaceAndOneLineEnd(text: string, at: number): number {
  let i = at;
  while (isSpaceOrTab(text.charCodeAt(i))) i++;
  if (text.charCodeAt(i) === 10) {
    i++;
    while (isSpaceOrTab(text.charCodeAt(i))) i++;
  }
  return i;
}

/** The end of the line `at` is on, past its line ending. */
function lineEndAfter(text: string, at: number): number {
  const newline = text.indexOf("\n", at);
  return newline === -1 ? text.length : newline + 1;
}

/** Whether only spaces and tabs come between `at` and the end of its line. */
function isRestOfLineBlank(text: string, at: number): boolean {
  let i = at;
  while (isSpaceOrTab(text.charCodeAt(i))) i++;
  return i >= text.length || text.charCodeAt(i) === 10 || text.charCodeAt(i) === 13;
}

/** The definition that starts at `text[at]` and where it ends (past its line ending), or null. */
function readDefinition(text: string, at: number): (Definition & { end: number }) | null {
  if (text.charCodeAt(at) !== 91 /* [ */) return null;
  let i = at + 1;
  let hasContent = false;
  for (;; i++) {
    if (i >= text.length || i - at - 1 > 999) return null;
    const code = text.charCodeAt(i);
    if (code === 92 && isAsciiPunctuation(text.charCodeAt(i + 1))) {
      i++;
      hasContent = true;
    } else if (code === 91) return null;
    else if (code === 93) break;
    else if (code !== 32 && code !== 9 && code !== 10) hasContent = true;
  }
  if (!hasContent || i - at - 1 > 999 || text.charCodeAt(i + 1) !== 58 /* : */) return null;
  const writtenLabel = text.slice(at + 1, i);
  const label = normalizeLabel(writtenLabel);
  const destinationStart = skipSpaceAndOneLineEnd(text, i + 2);
  if (destinationStart >= text.length) return null;
  const destination = readDestination(text, destinationStart);
  if (!destination) return null;
  const { url } = destination;
  const destinationEnd = destination.end;
  const after = text.charCodeAt(destinationEnd);
  if (!Number.isNaN(after) && !isSpaceOrTab(after) && after !== 10) return null;
  const withoutTitle = isRestOfLineBlank(text, destinationEnd) ? lineEndAfter(text, destinationEnd) : -1;
  const titleStart = skipSpaceAndOneLineEnd(text, destinationEnd);
  const closer = titleStart > destinationEnd ? titleCloser(text.charCodeAt(titleStart)) : 0;
  if (closer !== 0) {
    const close = scanTitle(text, titleStart + 1, closer);
    if (close >= 0 && isRestOfLineBlank(text, close + 1)) {
      return { label, writtenLabel, url, title: unescapeString(text.slice(titleStart + 1, close)), end: lineEndAfter(text, close + 1) };
    }
  }
  return withoutTitle === -1 ? null : { label, writtenLabel, url, title: null, end: withoutTitle };
}

/** What `finish` gives: the document's block tree and its definitions, first of each label. */
export interface BlockTree {
  document: Block;
  definitions: Map<string, Definition>;
}

/** What trying the block starts on a line found: nothing, a container (try again inside it), or a leaf. */
const Start = { None: 0, Container: 1, Leaf: 2 } as const;
type Start = (typeof Start)[keyof typeof Start];

/**
 * Reads the block structure of `text`, handing each block to `onClose` as it closes (its children
 * first) and keeping what that returns in its parent's `nodes`. Throws `too_deep` past maxDepth levels.
 */
export function parseBlocks(text: string, onClose: (block: Block) => unknown, hasMath = false): BlockTree {
  const parser = new BlockParser(onClose, hasMath);
  const lines: string[] = [];
  let from = 0;
  while (from < text.length) {
    let to = from;
    while (to < text.length) {
      const code = text.charCodeAt(to);
      if (code === 10 || code === 13) break;
      to++;
    }
    lines.push(text.slice(from, to));
    from = text.charCodeAt(to) === 13 && text.charCodeAt(to + 1) === 10 ? to + 2 : to + 1;
  }
  const upcoming = new UpcomingLines(lines);
  for (const line of lines) {
    upcoming.next++;
    parser.addLine(line, upcoming);
  }
  return parser.finish();
}

/** Lines given to `addLine` one after the other, so the parser can look ahead for the `$$` that closes one. */
export class UpcomingLines {
  readonly lines: readonly string[];
  /** The line after the one being read. */
  next = 0;
  /** A `$$` that opens before this line is never closed: looking for the closer of one before it ended here. */
  unclosedBefore = 0;

  constructor(lines: readonly string[]) {
    this.lines = lines;
  }
}

/** Reads blocks line by line, for a text that arrives in parts; `parseBlocks` reads a whole one. */
export class BlockParser {
  private readonly onClose: (block: Block) => unknown;
  private readonly document = new Block("document", null, 0);
  private tip: Block = this.document;
  private oldTip: Block = this.document;
  private lastMatchedContainer: Block = this.document;
  private allClosed = true;
  private readonly definitions = new Map<string, Definition>();

  private line = "";
  private lineNumber = 0;
  private offset = 0;
  private column = 0;
  private nextNonspace = 0;
  private nextNonspaceColumn = 0;
  private indent = 0;
  private isIndented = false;
  private isBlank = false;
  private partiallyConsumedTab = false;
  /** Set when a block start used the whole line (a heading, a fence, a table's delimiter row). */
  private isLineConsumed = false;
  /** Whether the line before this one was empty (see addLine). */
  private isLastLineEmpty = false;
  /** For `*`, `-` and `_`: see thematicRunStart; -1 until asked on this line. */
  private readonly thematicRuns = [-1, -1, -1];
  /** How many levels deep the tip is, the document being level 0. */
  private tipDepth = 0;

  private upcoming: UpcomingLines | undefined;
  /** Whether `$$` opens a block of TeX. */
  private readonly hasMath: boolean;

  constructor(onClose: (block: Block) => unknown, hasMath = false) {
    this.onClose = onClose;
    this.hasMath = hasMath;
  }

  /** The top-level block that later lines may still go into; null when the last one has closed. */
  get openTop(): Block | null {
    return this.document.lastChild;
  }

  /** Whether the next line would be text of an open code or HTML block, where a blank line counts. */
  get isInLiteralText(): boolean {
    return acceptsLines(this.tip.kind);
  }

  finish(): BlockTree {
    while (this.tip !== this.document) this.close(this.tip);
    this.close(this.document);
    return { document: this.document, definitions: this.definitions };
  }

  private findNextNonspace(): void {
    let i = this.offset;
    let column = this.column;
    for (;;) {
      const code = this.line.charCodeAt(i);
      if (code === 32) {
        i++;
        column++;
      } else if (code === 9) {
        i++;
        column += 4 - (column % 4);
      } else break;
    }
    this.isBlank = i >= this.line.length;
    this.nextNonspace = i;
    this.nextNonspaceColumn = column;
    this.indent = column - this.column;
    this.isIndented = this.indent >= 4;
  }

  private advanceNextNonspace(): void {
    this.offset = this.nextNonspace;
    this.column = this.nextNonspaceColumn;
    this.partiallyConsumedTab = false;
  }

  /** Moves `count` characters, or with `columns`, `count` columns (part of a tab when it spans more). */
  private advanceOffset(count: number, columns: boolean): void {
    const line = this.line;
    while (count > 0 && this.offset < line.length) {
      if (line.charCodeAt(this.offset) === 9) {
        const toTabStop = 4 - (this.column % 4);
        if (columns) {
          this.partiallyConsumedTab = toTabStop > count;
          const step = Math.min(count, toTabStop);
          this.column += step;
          if (!this.partiallyConsumedTab) this.offset++;
          count -= step;
        } else {
          this.partiallyConsumedTab = false;
          this.column += toTabStop;
          this.offset++;
          count--;
        }
      } else {
        this.partiallyConsumedTab = false;
        this.offset++;
        this.column++;
        count--;
      }
    }
  }

  private addChild(kind: BlockKind): Block {
    while (!canContain(this.tip.kind, kind)) this.close(this.tip);
    const depth = this.tipDepth + 1;
    if (depth > maxDepth) throw tooDeep("The Markdown");
    const block = new Block(kind, this.tip, this.lineNumber);
    this.tip.lastChild = block;
    this.tip.childCount++;
    this.tip = block;
    this.tipDepth = depth;
    return block;
  }

  private closeUnmatchedBlocks(): void {
    if (this.allClosed) return;
    while (this.oldTip !== this.lastMatchedContainer) {
      const parent = this.oldTip.parent!;
      this.close(this.oldTip);
      this.oldTip = parent;
    }
    this.allClosed = true;
  }

  /** Whether `block` (open, the last child of its parent) goes on with this line, and consumes its prefix. */
  private continues(block: Block): boolean | "lineDone" {
    switch (block.kind) {
      case "blockquote":
        if (this.isIndented || this.line.charCodeAt(this.nextNonspace) !== 62) return false;
        this.advanceNextNonspace();
        this.advanceOffset(1, false);
        if (isSpaceOrTab(this.line.charCodeAt(this.offset))) this.advanceOffset(1, true);
        return true;
      case "item": {
        const { markerOffset, padding } = block.list!;
        if (this.isBlank) {
          if (block.childCount === 0) return false;
          // A blank line indented past the item's content keeps the rest, as a code block in the item holds it.
          if (this.indent >= markerOffset + padding) this.advanceOffset(markerOffset + padding, true);
          else this.advanceNextNonspace();
          return true;
        }
        if (this.indent >= markerOffset + padding) {
          this.advanceOffset(markerOffset + padding, true);
          return true;
        }
        return false;
      }
      case "fencedCode": {
        const fence = block.fence!;
        if (!this.isIndented && this.line.charCodeAt(this.nextNonspace) === fence.char) {
          let end = this.nextNonspace;
          while (this.line.charCodeAt(end) === fence.char) end++;
          if (end - this.nextNonspace >= fence.length && isRestOfLineBlank(this.line, end)) {
            block.lastContentLine = this.lineNumber;
            this.close(block);
            return "lineDone";
          }
        }
        for (let i = fence.offset; i > 0 && isSpaceOrTab(this.line.charCodeAt(this.offset)); i--) this.advanceOffset(1, true);
        return true;
      }
      case "indentedCode":
        if (this.isIndented) {
          this.advanceOffset(4, true);
          return true;
        }
        if (this.isBlank) {
          this.advanceNextNonspace();
          return true;
        }
        return false;
      case "html":
        return !(this.isBlank && (block.level === 6 || block.level === 7));
      case "paragraph":
      case "table":
      case "math":
        return !this.isBlank;
      case "list":
        return true;
      default:
        return false;
    }
  }

  /** Reads `line`, the lines after which are `upcoming`. */
  addLine(line: string, upcoming: UpcomingLines): void {
    this.upcoming = upcoming;
    this.line = line.includes("\0") ? line.replace(/\0/g, "\uFFFD") : line;
    this.lineNumber++;
    this.thematicRuns.fill(-1);
    this.offset = 0;
    this.column = 0;
    this.partiallyConsumedTab = false;
    const isWholeLineBlank = isRestOfLineBlank(this.line, 0);

    // An empty line after an empty line that left the tip where its walk ended matches the same
    // path: nothing on that path changed. So a run of blank lines walks a deep path once.
    const isRepeatedEmptyLine = line === "" && this.isLastLineEmpty && this.tip === this.lastMatchedContainer;
    this.isLastLineEmpty = line === "";
    let container = isRepeatedEmptyLine ? this.tip : this.document;
    this.oldTip = this.tip;
    if (isRepeatedEmptyLine) this.findNextNonspace();
    for (;;) {
      if (isRepeatedEmptyLine) break;
      const last = container.lastChild;
      if (!last || !last.isOpen) break;
      this.findNextNonspace();
      const outcome = this.continues(last);
      if (outcome === "lineDone") {
        // A closing fence: the line belongs to the code block, and nothing else happens on it.
        return;
      }
      if (!outcome) break;
      container = last;
    }
    this.allClosed = container === this.oldTip;
    this.lastMatchedContainer = container;

    this.isLineConsumed = false;
    while (!acceptsLines(container.kind)) {
      this.findNextNonspace();
      const start = this.startBlock(container);
      if (start === Start.None) {
        this.advanceNextNonspace();
        break;
      }
      container = this.tip;
      if (start === Start.Leaf) break;
    }

    if (!this.allClosed && !this.isBlank && this.tip.kind === "paragraph") {
      // A lazy continuation line.
      this.tip.lines.push(this.line.slice(this.nextNonspace));
      this.markContent(this.tip);
      return;
    }
    this.closeUnmatchedBlocks();
    const tip = this.tip;
    if (acceptsLines(tip.kind) && !this.isLineConsumed) {
      this.addLiteralLine(tip);
      if (!isWholeLineBlank || tip.kind !== "indentedCode") this.markContent(tip);
      if (tip.kind === "html" && tip.level <= 5 && this.endsHtmlBlock(tip.level)) this.close(tip);
      if (tip.kind === "math") this.endMath(tip);
      return;
    }
    if (!this.isLineConsumed && !this.isBlank && this.offset < this.line.length) {
      const rest = this.line.slice(this.offset);
      if (tip.kind === "table") tip.table!.rows.push(splitRow(rest));
      else (tip.kind === "paragraph" ? tip : this.addChild("paragraph")).lines.push(rest);
    }
    if (!isWholeLineBlank) this.markContent(this.tip);
  }

  /**
   * Records that this line held content of `block`. The blocks around it learn it when it closes
   * (see close), so a line costs the same however deeply it nests.
   */
  private markContent(block: Block): void {
    block.lastContentLine = this.lineNumber;
  }

  private addLiteralLine(block: Block): void {
    let from = this.offset;
    let prefix = "";
    if (this.partiallyConsumedTab) {
      from++;
      prefix = " ".repeat(4 - (this.column % 4));
    }
    block.lines.push(prefix + this.line.slice(from));
  }

  /** Closes a block of TeX whose last line ends in `$$`, and takes the dollar signs off. */
  private endMath(block: Block): void {
    const last = block.lines.length - 1;
    const line = block.lines[last]!.trimEnd();
    // The opening line closes only with a second `$$`.
    if (!line.endsWith("$$") || (last === 0 && line.trimStart().length < 4)) return;
    block.lines[last] = line.slice(0, -2);
    block.lines[0] = block.lines[0]!.trimStart().slice(2);
    this.close(block);
  }

  /** Whether the TeX that opens at the end of this line's containers, with nothing closing it on the line, is closed by a later one. */
  private isMathClosedLater(container: Block): boolean {
    const upcoming = this.upcoming!;
    // The containers around the earlier `$$` go on up to where its search ended, and they are around this one too.
    if (upcoming.next < upcoming.unclosedBefore) return false;
    const around: Block[] = [];
    for (let block: Block | null = container; block; block = block.parent) if (block.kind === "blockquote" || block.kind === "item") around.push(block);
    around.reverse();
    const { line, offset, column, partiallyConsumedTab } = this;
    let isClosed = false;
    let at = upcoming.next;
    for (; at < upcoming.lines.length && !isClosed; at++) {
      if (!this.goesOn(upcoming.lines[at]!, around) || endsMathSearch(this.line, this.nextNonspace)) break;
      isClosed = this.line.trimEnd().endsWith("$$");
    }
    if (!isClosed) upcoming.unclosedBefore = at + 1;
    Object.assign(this, { line, offset, column, partiallyConsumedTab });
    this.findNextNonspace();
    return isClosed;
  }

  /** Whether `line` goes on with every one of `around` and has something in the last. */
  private goesOn(line: string, around: readonly Block[]): boolean {
    this.line = line;
    this.offset = 0;
    this.column = 0;
    this.partiallyConsumedTab = false;
    for (const block of around) {
      this.findNextNonspace();
      if (!this.continues(block)) return false;
    }
    this.findNextNonspace();
    return !this.isBlank;
  }

  private endsHtmlBlock(type: number): boolean {
    const end = htmlBlockEnds[type - 1]!;
    const rest = this.line.slice(this.offset);
    return typeof end === "string" ? rest.includes(end) : end.test(rest);
  }

  /**
   * Where the current line's closing run of `code` (`*`, `-` or `_`), spaces and tabs starts,
   * found once per line: a thematic break can start only inside it, so a line of nested list
   * markers isn't rescanned to its end at every level.
   */
  private thematicRunStart(code: number): number {
    const slot = code === 42 ? 0 : code === 45 ? 1 : 2;
    let start = this.thematicRuns[slot]!;
    if (start === -1) this.thematicRuns[slot] = start = runToLineEnd(this.line, code);
    return start;
  }

  /** Tries each block start on the current line, in CommonMark's order. */
  private startBlock(container: Block): Start {
    const line = this.line;
    const at = this.nextNonspace;
    const code = line.charCodeAt(at);
    if (this.isIndented) {
      if (this.tip.kind === "paragraph" || this.isBlank) return Start.None;
      this.advanceOffset(4, true);
      this.closeUnmatchedBlocks();
      this.addChild("indentedCode");
      return Start.Leaf;
    }
    if (Number.isNaN(code)) return Start.None;
    if (code === 62 /* > */) {
      this.advanceNextNonspace();
      this.advanceOffset(1, false);
      if (isSpaceOrTab(line.charCodeAt(this.offset))) this.advanceOffset(1, true);
      this.closeUnmatchedBlocks();
      this.addChild("blockquote");
      return Start.Container;
    }
    if (code === 35 /* # */) {
      let end = at;
      while (line.charCodeAt(end) === 35 && end - at < 7) end++;
      const level = end - at;
      if (level <= 6 && (isSpaceOrTab(line.charCodeAt(end)) || end >= line.length)) {
        this.closeUnmatchedBlocks();
        const heading = this.addChild("heading");
        heading.level = level;
        heading.text = atxHeadingText(line, end);
        this.close(heading);
        this.isLineConsumed = true;
        return Start.Leaf;
      }
    }
    if (code === 96 || code === 126) {
      let end = at;
      while (line.charCodeAt(end) === code) end++;
      const length = end - at;
      if (length >= 3) {
        const info = line.slice(end).trim();
        if (code !== 96 || !info.includes("`")) {
          this.closeUnmatchedBlocks();
          const block = this.addChild("fencedCode");
          block.fence = { char: code, length, offset: this.indent };
          block.info = unescapeString(trimSpaceAndTab(line.slice(end)));
          this.isLineConsumed = true;
          return Start.Leaf;
        }
      }
    }
    const opening = code === 36 && this.hasMath ? mathBlockOpening(line, at, container.kind === "paragraph" || (!this.allClosed && this.tip.kind === "paragraph")) : null;
    if (opening === "whole" || (opening === "open" && this.isMathClosedLater(container))) {
      this.closeUnmatchedBlocks();
      this.addChild("math");
      return Start.Leaf;
    }
    if (code === 60) {
      const isLazyParagraph = !this.allClosed && !this.isBlank && this.tip.kind === "paragraph";
      const type = htmlBlockStart(line, at, container.kind !== "paragraph" && !isLazyParagraph);
      if (type) {
        this.closeUnmatchedBlocks();
        const block = this.addChild("html");
        block.level = type;
        return Start.Leaf;
      }
    }
    if ((code === 61 || code === 45) && container.kind === "paragraph" && isSetextUnderline(line, at)) {
      this.readParagraphDefinitions(container);
      const rest = paragraphRest(container);
      if (rest !== null) {
        this.closeUnmatchedBlocks();
        // The heading takes the paragraph's place, from its first line to the underline.
        const parent = container.parent!;
        container.isOpen = false;
        parent.lastChild = null;
        this.tip = parent;
        this.tipDepth--;
        const heading = new Block("heading", parent, container.startLine);
        heading.level = code === 61 ? 1 : 2;
        heading.text = trimSpaceAndTab(rest);
        heading.isOpen = false;
        heading.lastContentLine = this.lineNumber;
        this.handOver(heading, this.onClose(heading));
        this.isLineConsumed = true;
        return Start.Leaf;
      }
    }
    if ((code === 42 || code === 45 || code === 95) && at >= this.thematicRunStart(code) && isThematicBreak(line, at, code)) {
      this.closeUnmatchedBlocks();
      const block = this.addChild("thematicBreak");
      this.close(block);
      this.isLineConsumed = true;
      return Start.Leaf;
    }
    const marker = this.readListMarker(container);
    if (marker) {
      this.closeUnmatchedBlocks();
      const list = this.tip.kind === "list" && sameList(this.tip.list!, marker) ? this.tip : null;
      if (!list) {
        const created = this.addChild("list");
        created.list = marker;
      }
      const item = this.addChild("item");
      item.list = marker;
      return Start.Container;
    }
    if (container.kind === "paragraph" && (code === 124 || code === 58 || code === 45)) {
      const align = readDelimiterRow(line, at);
      const header = container.lines[container.lines.length - 1];
      if (align && header !== undefined) {
        const headerCells = splitRow(header);
        if (headerCells.length === align.length) {
          this.closeUnmatchedBlocks();
          container.lines.pop();
          if (container.lines.length) this.close(container);
          else {
            container.parent!.lastChild = null;
            container.isOpen = false;
            this.tip = container.parent!;
            this.tipDepth--;
          }
          const table = this.addChild("table");
          table.table = { align, rows: [headerCells] };
          this.isLineConsumed = true;
          return Start.Leaf;
        }
      }
    }
    return Start.None;
  }

  /** The list item marker at the current position, consumed with the spaces after it, or null. */
  private readListMarker(container: Block): ListMarker | null {
    const line = this.line;
    const at = this.nextNonspace;
    const code = line.charCodeAt(at);
    let isOrdered = false;
    let marker = code;
    let start = 1;
    let end = at;
    if (code === 42 || code === 43 || code === 45) {
      end = at + 1;
    } else {
      while (end - at < 9 && line.charCodeAt(end) >= 48 && line.charCodeAt(end) <= 57) end++;
      const delimiter = line.charCodeAt(end);
      if (end === at || (delimiter !== 46 && delimiter !== 41)) return null;
      if (container.kind === "paragraph" && line.slice(at, end) !== "1") return null;
      isOrdered = true;
      marker = delimiter;
      start = Number(line.slice(at, end));
      end++;
    }
    const after = line.charCodeAt(end);
    if (!isSpaceOrTab(after) && !Number.isNaN(after)) return null;
    if (container.kind === "paragraph" && isRestOfLineBlank(line, end)) return null;
    const markerOffset = this.indent;
    this.advanceNextNonspace();
    this.advanceOffset(end - at, true);
    const spacesStartColumn = this.column;
    const spacesStartOffset = this.offset;
    do {
      this.advanceOffset(1, true);
    } while (this.column - spacesStartColumn < 5 && isSpaceOrTab(line.charCodeAt(this.offset)));
    const isBlankItem = this.offset >= line.length && !this.partiallyConsumedTab;
    const spacesAfterMarker = this.column - spacesStartColumn;
    let padding: number;
    if (spacesAfterMarker >= 5 || spacesAfterMarker < 1 || isBlankItem) {
      padding = end - at + 1;
      this.column = spacesStartColumn;
      this.offset = spacesStartOffset;
      this.partiallyConsumedTab = false;
      if (isSpaceOrTab(line.charCodeAt(this.offset))) this.advanceOffset(1, true);
    } else {
      padding = end - at + spacesAfterMarker;
    }
    return { isOrdered, marker, start, markerOffset, padding };
  }

  private readParagraphDefinitions(paragraph: Block): readonly Definition[] {
    // A definition starts with `[`; most paragraphs are spared the work.
    if (!paragraph.definitions && paragraph.lines[0]?.charCodeAt(0) !== 91) return noDefinitions;
    paragraph.definitions ??= { end: 0, isDone: false };
    const found: Definition[] = [];
    readDefinitions(joinLines(paragraph.lines), paragraph.definitions, found);
    for (const definition of found) if (!this.definitions.has(definition.label)) this.definitions.set(definition.label, definition);
    return found;
  }

  /**
   * Hands a closed block over to its parent: the parent learns its last line (for list tightness)
   * and keeps `node`, what onClose made of it, and the block itself is let go.
   */
  private handOver(block: Block, node: unknown): void {
    const parent = block.parent;
    if (!parent) return;
    if (parent.lastContentLine < block.lastContentLine) parent.lastContentLine = block.lastContentLine;
    if (parent.lastChildEnd !== -1 && block.startLine > parent.lastChildEnd + 1) parent.hasGap = true;
    parent.lastChildEnd = block.lastContentLine;
    // A blank line between two blocks of an item makes its list loose.
    if (block.kind === "item" && block.hasGap) parent.hasGap = true;
    if (node !== null && node !== undefined) parent.nodes.push(node);
    if (parent.lastChild === block) parent.lastChild = null;
  }

  private close(block: Block): void {
    if (!block.isOpen) return;
    block.isOpen = false;
    if (this.tip === block) {
      this.tip = block.parent ?? this.document;
      this.tipDepth = Math.max(0, this.tipDepth - 1);
    }
    switch (block.kind) {
      case "paragraph": {
        this.readParagraphDefinitions(block);
        const rest = paragraphRest(block);
        // Only definitions: the paragraph gives way to them, and they make no node.
        if (rest === null) {
          this.handOver(block, null);
          return;
        }
        block.text = rest;
        break;
      }
      case "indentedCode": {
        let end = block.lines.length;
        while (end > 0 && isRestOfLineBlank(block.lines[end - 1]!, 0)) end--;
        block.lines.length = end;
        break;
      }
      case "list":
        block.isTight = !block.hasGap;
        break;
      default:
        break;
    }
    this.handOver(block, this.onClose(block));
  }
}

const noDefinitions: readonly Definition[] = [];

function joinLines(lines: readonly string[]): string {
  return lines.length === 1 ? lines[0]! : lines.join("\n");
}

/** A paragraph's text after its definitions, with the spaces at its end removed, or null when none is left. */
function paragraphRest(paragraph: Block): string | null {
  const text = joinLines(paragraph.lines);
  let start = paragraph.definitions?.end ?? 0;
  if (text.charCodeAt(start) === 10) start++;
  const trimmed = trimEndSpaceAndTab(text.slice(start));
  return /[^ \t\n]/.test(trimmed) ? trimmed : null;
}

function trimEndSpaceAndTab(text: string): string {
  let end = text.length;
  while (end > 0 && isSpaceOrTab(text.charCodeAt(end - 1))) end--;
  return text.slice(0, end);
}

function trimSpaceAndTab(text: string): string {
  let start = 0;
  while (start < text.length && isSpaceOrTab(text.charCodeAt(start))) start++;
  return trimEndSpaceAndTab(text.slice(start));
}

/** An ATX heading's text: the rest of the line without its closing sequence of `#`. */
function atxHeadingText(line: string, from: number): string {
  let end = line.length;
  while (end > from && isSpaceOrTab(line.charCodeAt(end - 1))) end--;
  let hashes = end;
  while (hashes > from && line.charCodeAt(hashes - 1) === 35) hashes--;
  if (hashes < end && (hashes === from || isSpaceOrTab(line.charCodeAt(hashes - 1)))) end = hashes;
  return trimSpaceAndTab(line.slice(from, end));
}

function isSetextUnderline(line: string, at: number): boolean {
  const code = line.charCodeAt(at);
  let i = at;
  while (line.charCodeAt(i) === code) i++;
  return isRestOfLineBlank(line, i);
}

/** Where the run of `code`, spaces and tabs that ends `line` starts. */
function runToLineEnd(line: string, code: number): number {
  let i = line.length;
  while (i > 0) {
    const c = line.charCodeAt(i - 1);
    if (c !== code && !isSpaceOrTab(c)) break;
    i--;
  }
  return i;
}

function isThematicBreak(line: string, at: number, code: number): boolean {
  let count = 0;
  for (let i = at; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === code) count++;
    else if (!isSpaceOrTab(c)) return false;
  }
  return count >= 3;
}

function sameList(list: ListMarker, item: ListMarker): boolean {
  return list.isOrdered === item.isOrdered && list.marker === item.marker;
}


/**
 * A table row's cells: split at pipes a backslash does not escape, with an outer pipe at either
 * end dropped and spaces around each cell trimmed. `\|` reads as `|` in the cell.
 */
export function splitRow(line: string): string[] {
  const cells: string[] = [];
  let text = trimSpaceAndTab(line);
  if (text.charCodeAt(0) === 124) {
    text = text.slice(1);
    // A lone pipe is a row of no cells.
    if (text === "") return cells;
  }
  let cell = "";
  let from = 0;
  let endsWithPipe = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 92 && text.charCodeAt(i + 1) === 124) {
      cell += text.slice(from, i) + "|";
      from = i + 2;
      i++;
    } else if (code === 92) {
      i++;
    } else if (code === 124) {
      cells.push(trimSpaceAndTab(cell + text.slice(from, i)));
      cell = "";
      from = i + 1;
      endsWithPipe = i === text.length - 1;
    }
  }
  if (!endsWithPipe || cells.length === 0) cells.push(trimSpaceAndTab(cell + text.slice(from)));
  return cells;
}

/** A table's delimiter row (`| --- | :-: |`): its column alignments, or null when the line is not one. */
function readDelimiterRow(line: string, at: number): ColumnAlignment[] | null {
  const text = trimSpaceAndTab(line.slice(at));
  const align: ColumnAlignment[] = [];
  let hasPipe = text.charCodeAt(0) === 124;
  let i = hasPipe ? 1 : 0;
  while (i < text.length) {
    while (isSpaceOrTab(text.charCodeAt(i))) i++;
    if (i >= text.length) break;
    const isLeft = text.charCodeAt(i) === 58;
    if (isLeft) i++;
    const dashes = i;
    while (text.charCodeAt(i) === 45) i++;
    if (i === dashes) return null;
    const isRight = text.charCodeAt(i) === 58;
    if (isRight) i++;
    while (isSpaceOrTab(text.charCodeAt(i))) i++;
    align.push(isLeft && isRight ? "center" : isLeft ? "left" : isRight ? "right" : null);
    if (i >= text.length) break;
    if (text.charCodeAt(i) !== 124) return null;
    hasPipe = true;
    i++;
  }
  // Without a pipe, a lone column needs a colon: a row of dashes alone is a setext underline or a break.
  return align.length && (hasPipe || text.includes(":")) ? align : null;
}
