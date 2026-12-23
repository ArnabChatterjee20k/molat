// The inline phase of reading Markdown (CommonMark §6, plus GFM strikethrough and, on request,
// extended autolinks): one left-to-right pass over a paragraph's text that turns code spans,
// autolinks, raw HTML, escapes and references into nodes as it meets them, and keeps emphasis
// delimiters and brackets on stacks until they pair (the spec's appendix, "phase 2"). Every scan
// that looks ahead either consumes what it scanned, stops at a character that starts the next
// attempt, or is answered from a cursor or a memo, so the pass is linear in the text.
//
// The delimiter and bracket handling follows commonmark.js (lib/inlines.js, BSD-2-Clause,
// Copyright (c) 2014 John MacFarlane); see packages/format/NOTICE.md.
import { isAsciiLetter, isAttributeNameChar, isAttributeNameStart, isTagNameChar, isUnquotedValueStop, normalizeLabel, readDestination, scanTitle, titleCloser, type Definition } from "./block-parser.ts";
import { isAsciiPunctuation, readCharacterReference } from "./character-references.ts";
import { mathSpansIn, type Stretch } from "./math-span.ts";
import type { ImageNode, LinkNode, PhrasingNode, TextNode } from "./syntax.ts";

export interface InlineOptions {
  readonly definitions: ReadonlyMap<string, Definition>;
  /** A reference link's label as the input wrote it, when the text was rewritten before it was given here. */
  readonly labelAsWritten?: ((label: string) => string) | undefined;
  /** Reads `*`, `_` and `~` as plain text. */
  readonly isEmphasisOff?: boolean;
  /** Turns bare `www.`, `http://`, `https://`, `ftp://` and email addresses into links (GFM). */
  readonly hasAutolinkLiterals?: boolean;
  /** Reads `$…$` as TeX. */
  readonly hasMath?: boolean;
  /** Where something stands in for set-aside markup, in order. No TeX runs across one. */
  readonly setAsideIn?: ((text: string) => readonly Stretch[]) | undefined;
  /**
   * With emphasis on, the read stops with `TooManyDelimiters` as soon as the text holds more `*`,
   * `_` and `~` than this, so a caller that then reads it with emphasis off pays for both reads
   * only up to this many delimiters.
   */
  readonly maxDelimiters?: number;
}

/** Thrown by `parseInlines` past `maxDelimiters`. */
export class TooManyDelimiters extends Error {}

export interface InlineResult {
  nodes: PhrasingNode[];
  /** How many `*`, `_` and `~` the text holds where emphasis could open or close. */
  delimiterCount: number;
}

/** A node in the list the pass builds, with the source span of a text node. */
interface Piece {
  node: PhrasingNode | PendingText;
  prev: Piece | null;
  next: Piece | null;
}

/** Text before it is merged with its neighbours: `raw` is a span of the source. */
interface PendingText {
  type: "pendingText";
  value: string;
  rawStart: number;
  rawEnd: number;
}

interface Delimiter {
  piece: Piece & { node: PendingText };
  /** Where the run starts in the text; delimiters on the stack are in this order. */
  position: number;
  char: number;
  count: number;
  originalCount: number;
  canOpen: boolean;
  canClose: boolean;
  prev: Delimiter | null;
  next: Delimiter | null;
}

/**
 * An opening `[` or `![`. It is written into the text around it like any other character, and gets
 * a place of its own among the pieces only when it forms a link or an image, so a bracket that
 * nothing closes costs this entry and no more.
 */
interface Bracket {
  isImage: boolean;
  /** Where the bracket's text starts. */
  textStart: number;
  /** The last piece when the bracket was read: the piece after it holds the bracket. */
  previousPiece: Piece | null;
  /** Where the bracket is in the value of the piece that holds it. */
  valueStart: number;
  /** The top of the delimiter stack when the bracket was read. */
  previousDelimiter: Delimiter | null;
}

const isSpaceOrTab = (code: number): boolean => code === 32 || code === 9;

/** Characters the pass stops at; everything else is copied as text. */
const special = new Uint8Array(128);
for (const char of "\\`*_~[]!<&$\n") special[char.charCodeAt(0)] = 1;

const unicodeWhitespace = /[\p{Zs}\t\n\f\r]/u;
const unicodePunctuation = /[\p{P}\p{S}]/u;

/** The code point that ends just before `at`, or -1 at the start. */
function codePointBefore(text: string, at: number): number {
  if (at <= 0) return -1;
  const low = text.charCodeAt(at - 1);
  if (low >= 0xdc00 && low <= 0xdfff && at >= 2) {
    const high = text.charCodeAt(at - 2);
    if (high >= 0xd800 && high <= 0xdbff) return (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
  }
  return low;
}

function isWhitespaceCode(code: number): boolean {
  if (code < 0) return true;
  if (code < 128) return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
  return unicodeWhitespace.test(String.fromCodePoint(code));
}

function isPunctuationCode(code: number): boolean {
  if (code < 0) return false;
  if (code < 128) return isAsciiPunctuation(code);
  return unicodePunctuation.test(String.fromCodePoint(code));
}

/** Skips spaces and tabs, at most one line ending, and the spaces and tabs after it. */
function skipSpace(text: string, at: number): number {
  let i = at;
  while (isSpaceOrTab(text.charCodeAt(i))) i++;
  if (text.charCodeAt(i) === 10) {
    i++;
    while (isSpaceOrTab(text.charCodeAt(i))) i++;
  }
  return i;
}

/** Reads the inlines of one paragraph, heading or table cell. */
export function parseInlines(text: string, options: InlineOptions): InlineResult {
  if (!options.hasAutolinkLiterals && isPlainText(text)) return { nodes: text ? [{ type: "text", value: text, raw: text }] : [], delimiterCount: 0 };
  return new InlineParser(text, options).parse();
}

/**
 * Where `text`, read without TeX, has its images, the brackets, addresses and titles of its links, its autolinks, bare
 * addresses and tags, in order. A dollar sign there belongs to them.
 */
export function addressesIn(text: string, options: InlineOptions): Stretch[] {
  const found = new InlineParser(text, { ...options, hasMath: false, isEmphasisOff: true }).addresses();
  const all: Stretch[] = [];
  let from = 0;
  for (const stretch of found) {
    addBareAddresses(text, from, stretch.start, all);
    all.push(stretch);
    from = stretch.end;
  }
  addBareAddresses(text, from, text.length, all);
  return all;
}

// A bare address up to the space or `<` after it, or the characters around the `@` of an email address.
const bareAddress = /(?<![^\s*_~(])(?:www\.|(?:https?|ftp):\/\/)[^\s<]+|(?<=[\w.+-])@[\w-]+\.[^\s<]/gi;

/** Adds the bare addresses that start in `text` from `from` to `to`, cut off at `to`. */
function addBareAddresses(text: string, from: number, to: number, out: Stretch[]): void {
  for (const match of text.slice(from, to).matchAll(bareAddress)) out.push({ start: from + match.index, end: from + match.index + match[0].length });
}

/** Whether `text` holds none of the characters the pass stops at: it reads as itself. */
function isPlainText(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128 && special[code] === 1) return false;
  }
  return true;
}

class InlineParser {
  private readonly text: string;
  private readonly options: InlineOptions;
  private head: Piece | null = null;
  private tail: Piece | null = null;
  private delimiters: Delimiter | null = null;
  private readonly brackets: Bracket[] = [];
  /** Brackets below this index (links only) may not form a link: a link is never inside another. */
  private inactiveBelow = 0;
  private delimiterCount = 0;
  /** Where the last `]` is: a `[` after it can never close, so it is read as text. */
  private readonly lastCloseBracket: number;

  /** Text read so far and not yet put in a piece, with the span of source it came from. */
  private buffer = "";
  private bufferStart = -1;
  private bufferEnd = 0;
  /** Where the characters at the end of the buffer start being copied as written; -1 when they are not. */
  private literalRunStart = -1;

  private readonly mathEnd: (at: number) => number;
  /** Where links, images, autolinks and tags are, when asked for (see addressesIn). */
  private taken: Stretch[] | undefined;

  /** For each backtick run length, the run starts after a cursor (code span closers). */
  private backtickRuns: Map<number, { starts: number[]; next: number }> | undefined;
  /** Count of unescaped `[` and `]` before each index, for checking link labels. */
  private bracketCounts: Int32Array | undefined;
  /** Results of reading a tag's attributes from a position (end, or -1). */
  private attributeMemo: Map<number, number> | undefined;
  /** Where each closer the pass looked for last occurs (`lastIndexOf`), made on first use. */
  private lastIndexes: Map<string, number> | undefined;

  constructor(text: string, options: InlineOptions) {
    this.text = text;
    this.options = options;
    this.lastCloseBracket = text.lastIndexOf("]");
    this.mathEnd = options.hasMath ? mathSpansIn(text, () => [...addressesIn(text, options), ...(options.setAsideIn?.(text) ?? [])].sort((a, b) => a.start - b.start)) : () => -1;
  }

  addresses(): Stretch[] {
    this.taken = [];
    this.parse();
    return this.taken.sort((a, b) => a.start - b.start);
  }

  parse(): InlineResult {
    const text = this.text;
    let i = 0;
    while (i < text.length) {
      const code = text.charCodeAt(i);
      if (code >= 128 || special[code] === 0) {
        let end = i + 1;
        while (end < text.length) {
          const next = text.charCodeAt(end);
          if (next < 128 && special[next] === 1) break;
          end++;
        }
        this.appendLiteral(i, end);
        i = end;
        continue;
      }
      i = this.special(code, i);
    }
    this.flush();
    this.processEmphasis(null);
    let nodes = this.collect(this.head, null);
    if (this.options.hasAutolinkLiterals) nodes = withAutolinkLiterals(nodes);
    return { nodes, delimiterCount: this.delimiterCount };
  }

  private special(code: number, at: number): number {
    const text = this.text;
    switch (code) {
      case 10:
        return this.lineEnding(at);
      case 92 /* \ */: {
        const next = text.charCodeAt(at + 1);
        if (next === 10) {
          this.flush();
          this.append({ type: "break" });
          return skipLeadingSpace(text, at + 2);
        }
        if (isAsciiPunctuation(next)) {
          this.appendValue(text[at + 1]!, at, at + 2);
          return at + 2;
        }
        this.appendLiteral(at, at + 1);
        return at + 1;
      }
      case 38 /* & */: {
        const reference = readCharacterReference(text, at);
        if (reference) {
          this.appendValue(reference.value, at, reference.end);
          return reference.end;
        }
        this.appendLiteral(at, at + 1);
        return at + 1;
      }
      case 96:
        return this.codeSpan(at);
      case 36 /* $ */:
        return this.dollars(at);
      case 42:
      case 95:
      case 126:
        return this.delimiterRun(code, at);
      case 91 /* [ */:
        this.openBracket(at, at + 1, false);
        return at + 1;
      case 33 /* ! */:
        if (text.charCodeAt(at + 1) === 91) {
          this.openBracket(at, at + 2, true);
          return at + 2;
        }
        this.appendLiteral(at, at + 1);
        return at + 1;
      case 93 /* ] */:
        return this.closeBracket(at);
      case 60 /* < */: {
        const end = this.autolink(at) || this.rawHtml(at);
        if (end) {
          this.taken?.push({ start: at, end });
          return end;
        }
        this.appendLiteral(at, at + 1);
        return at + 1;
      }
      default:
        this.appendLiteral(at, at + 1);
        return at + 1;
    }
  }

  // --- Text and pieces ---

  /** Copies `text[start..end)` as written. The copy is made when the run ends, in one slice. */
  private appendLiteral(start: number, end: number): void {
    if (this.bufferStart === -1) this.bufferStart = start;
    if (this.literalRunStart === -1 || this.bufferEnd !== start) {
      this.endLiteralRun();
      this.literalRunStart = start;
    }
    this.bufferEnd = end;
  }

  /** Moves the literal run at the end of the buffer, up to `end`, into `buffer`. */
  private endLiteralRun(end = this.bufferEnd): void {
    if (this.literalRunStart !== -1) this.buffer += this.text.slice(this.literalRunStart, end);
    this.literalRunStart = -1;
  }

  /** Adds `value`, read from `text[start..end)` (an escape or a reference). */
  private appendValue(value: string, start: number, end: number): void {
    if (this.bufferStart === -1) this.bufferStart = start;
    this.endLiteralRun();
    this.buffer += value;
    this.bufferEnd = end;
  }

  /** Puts the buffered text in a piece whose source ends at `rawEnd`. */
  private flush(rawEnd = this.bufferEnd): void {
    this.endLiteralRun();
    if (this.bufferStart !== -1) this.append({ type: "pendingText", value: this.buffer, rawStart: this.bufferStart, rawEnd });
    this.buffer = "";
    this.bufferStart = -1;
    this.literalRunStart = -1;
  }

  private append(node: Piece["node"]): Piece {
    const piece: Piece = { node, prev: this.tail, next: null };
    if (this.tail) this.tail.next = piece;
    else this.head = piece;
    this.tail = piece;
    return piece;
  }

  private appendText(value: string, start: number, end: number): Piece & { node: PendingText } {
    this.flush();
    return this.append({ type: "pendingText", value, rawStart: start, rawEnd: end }) as Piece & { node: PendingText };
  }

  private remove(piece: Piece): void {
    if (piece.prev) piece.prev.next = piece.next;
    else this.head = piece.next;
    if (piece.next) piece.next.prev = piece.prev;
    else this.tail = piece.prev;
  }

  /** Inserts `node` after `after` (or first, when null). */
  private insertAfter(after: Piece | null, node: Piece["node"]): Piece {
    const next = after ? after.next : this.head;
    const piece: Piece = { node, prev: after, next };
    if (after) after.next = piece;
    else this.head = piece;
    if (next) next.prev = piece;
    else this.tail = piece;
    return piece;
  }

  /** The nodes of the pieces from `first` up to (not including) `stop`, adjacent text merged. */
  private collect(first: Piece | null, stop: Piece | null): PhrasingNode[] {
    const nodes: PhrasingNode[] = [];
    let text: TextNode | null = null;
    // The values of a run of text pieces, joined once: adding each to the last would leave a
    // string made of one part per piece, which the result then keeps.
    const values: string[] = [];
    let rawStart = 0;
    let rawEnd = 0;
    const endText = (): void => {
      if (text) {
        if (values.length > 1) text.value = values.join("");
        text.raw = this.text.slice(rawStart, rawEnd);
      }
      text = null;
      values.length = 0;
    };
    for (let piece = first; piece && piece !== stop; piece = piece.next) {
      const node = piece.node;
      if (node.type === "pendingText") {
        if (node.value === "" && node.rawStart === node.rawEnd) continue;
        values.push(node.value);
        if (text) {
          rawEnd = node.rawEnd;
        } else {
          text = { type: "text", value: node.value, raw: "" };
          rawStart = node.rawStart;
          rawEnd = node.rawEnd;
          nodes.push(text);
        }
      } else {
        endText();
        nodes.push(node);
      }
    }
    endText();
    return nodes.filter((node) => node.type !== "text" || node.value !== "");
  }

  // --- Line endings ---

  private lineEnding(at: number): number {
    const text = this.text;
    // Spaces and tabs typed at the end of the line are dropped; two or more spaces make a hard break.
    let spaces = 0;
    let blank = 0;
    if (this.literalRunStart !== -1 && this.bufferEnd === at) {
      for (let i = at - 1; i >= this.literalRunStart; i--) {
        const code = text.charCodeAt(i);
        if (code === 32) {
          if (blank === spaces) spaces++;
        } else if (code !== 9) break;
        blank++;
      }
    }
    // The blanks are all in the literal run, so they are left out of it.
    this.endLiteralRun(this.bufferEnd - blank);
    const next = skipLeadingSpace(text, at + 1);
    if (spaces >= 2) {
      this.flush(at - blank);
      this.append({ type: "break" });
      return next;
    }
    if (this.bufferStart === -1) this.bufferStart = at - blank;
    this.buffer += "\n";
    this.bufferEnd = next;
    return next;
  }

  // --- TeX ---

  private dollars(at: number): number {
    const text = this.text;
    let end = this.mathEnd(at);
    if (end !== -1) {
      this.flush();
      this.append({ type: "inlineMath", value: text.slice(at + 1, end - 1).replace(/\n/g, " ") });
      return end;
    }
    // None of the dollar signs in a row can open.
    end = at + 1;
    while (text.charCodeAt(end) === 36) end++;
    this.appendLiteral(at, end);
    return end;
  }

  // --- Code spans ---

  private codeSpan(at: number): number {
    const text = this.text;
    let end = at;
    while (text.charCodeAt(end) === 96) end++;
    const length = end - at;
    const close = this.nextBacktickRun(end, length);
    if (close === -1) {
      this.appendLiteral(at, end);
      return end;
    }
    let content = text.slice(end, close).replace(/\n/g, " ");
    if (content.length >= 2 && content.charCodeAt(0) === 32 && content.charCodeAt(content.length - 1) === 32 && /[^ ]/.test(content)) content = content.slice(1, -1);
    this.flush();
    this.append({ type: "inlineCode", value: content });
    return close + length;
  }

  /** The start of the first run of exactly `length` backticks at or after `from`, or -1. */
  private nextBacktickRun(from: number, length: number): number {
    if (!this.backtickRuns) {
      const runs = new Map<number, { starts: number[]; next: number }>();
      const text = this.text;
      for (let i = text.indexOf("`"); i !== -1; ) {
        let to = i;
        while (text.charCodeAt(to) === 96) to++;
        let list = runs.get(to - i);
        if (!list) runs.set(to - i, (list = { starts: [], next: 0 }));
        list.starts.push(i);
        i = text.indexOf("`", to);
      }
      this.backtickRuns = runs;
    }
    const list = this.backtickRuns.get(length);
    if (!list) return -1;
    while (list.next < list.starts.length && list.starts[list.next]! < from) list.next++;
    return list.next < list.starts.length ? list.starts[list.next]! : -1;
  }

  // --- Emphasis ---

  private delimiterRun(char: number, at: number): number {
    const text = this.text;
    let end = at;
    while (text.charCodeAt(end) === char) end++;
    const count = end - at;
    if (!this.options.isEmphasisOff && this.delimiterCount + count > (this.options.maxDelimiters ?? Infinity)) throw new TooManyDelimiters();
    if (char === 126 && count > 2) {
      this.delimiterCount += count;
      this.appendLiteral(at, end);
      return end;
    }
    this.delimiterCount += count;
    if (this.options.isEmphasisOff) {
      this.appendLiteral(at, end);
      return end;
    }
    const before = codePointBefore(text, at);
    const after = end < text.length ? text.codePointAt(end)! : -1;
    const isAfterWhitespace = isWhitespaceCode(after);
    const isAfterPunctuation = isPunctuationCode(after);
    const isBeforeWhitespace = isWhitespaceCode(before);
    const isBeforePunctuation = isPunctuationCode(before);
    const isLeftFlanking = !isAfterWhitespace && (!isAfterPunctuation || isBeforeWhitespace || isBeforePunctuation);
    const isRightFlanking = !isBeforeWhitespace && (!isBeforePunctuation || isAfterWhitespace || isAfterPunctuation);
    let canOpen = isLeftFlanking;
    let canClose = isRightFlanking;
    if (char === 95) {
      canOpen = isLeftFlanking && (!isRightFlanking || isBeforePunctuation);
      canClose = isRightFlanking && (!isLeftFlanking || isAfterPunctuation);
    }
    const piece = this.appendText(text.slice(at, end), at, end);
    if (canOpen || canClose) {
      const delimiter: Delimiter = { piece, position: at, char, count, originalCount: count, canOpen, canClose, prev: this.delimiters, next: null };
      if (this.delimiters) this.delimiters.next = delimiter;
      this.delimiters = delimiter;
    }
    return end;
  }

  private removeDelimiter(delimiter: Delimiter): void {
    if (delimiter.prev) delimiter.prev.next = delimiter.next;
    if (delimiter.next) delimiter.next.prev = delimiter.prev;
    else this.delimiters = delimiter.prev;
  }

  /** Pairs the delimiters above `bottom` into emphasis, strong emphasis and strikethrough. */
  private processEmphasis(bottom: Delimiter | null): void {
    let closer: Delimiter | null = this.delimiters;
    while (closer && closer.prev !== bottom) closer = closer.prev;
    if (closer === bottom) closer = null;
    // Where the search for an opener stopped before, per kind of closer: openers at or below that
    // position never match one. Kept as a position, not a delimiter: the delimiter may be paired
    // and removed later, and the search must still stop there.
    const openersBottom = new Map<number, number>();
    while (closer) {
      if (!closer.canClose) {
        closer = closer.next;
        continue;
      }
      const key = closer.char === 126 ? 1000 + closer.count : closer.char * 8 + (closer.originalCount % 3) * 2 + (closer.canOpen ? 1 : 0);
      const stop = openersBottom.get(key) ?? -1;
      let opener = closer.prev;
      let isFound = false;
      while (opener && opener !== bottom && opener.position > stop) {
        if (opener.char === closer.char && opener.canOpen) {
          if (closer.char === 126) {
            isFound = opener.count === closer.count;
          } else {
            const isOddMatch = (opener.canClose || closer.canOpen) && (opener.originalCount + closer.originalCount) % 3 === 0 && !(opener.originalCount % 3 === 0 && closer.originalCount % 3 === 0);
            isFound = !isOddMatch;
          }
          if (isFound) break;
        }
        opener = opener.prev;
      }
      if (!isFound || !opener) {
        openersBottom.set(key, closer.prev ? closer.prev.position : -1);
        const next: Delimiter | null = closer.next;
        if (!closer.canOpen) this.removeDelimiter(closer);
        closer = next;
        continue;
      }
      const used = closer.char === 126 ? closer.count : opener.count >= 2 && closer.count >= 2 ? 2 : 1;
      opener.count -= used;
      closer.count -= used;
      const openerText = opener.piece.node;
      openerText.value = openerText.value.slice(0, openerText.value.length - used);
      openerText.rawEnd -= used;
      const closerText = closer.piece.node;
      closerText.value = closerText.value.slice(used);
      closerText.rawStart += used;
      const children = this.collect(opener.piece.next, closer.piece);
      const type = closer.char === 126 ? "delete" : used === 2 ? "strong" : "emphasis";
      // Unlink the wrapped pieces and put the new node in their place.
      opener.piece.next = closer.piece;
      closer.piece.prev = opener.piece;
      this.insertAfter(opener.piece, { type, children });
      // Delimiters between the two are now plain text.
      opener.next = closer;
      closer.prev = opener;
      if (opener.count === 0) {
        this.remove(opener.piece);
        this.removeDelimiter(opener);
      }
      if (closer.count === 0) {
        const next: Delimiter | null = closer.next;
        this.remove(closer.piece);
        this.removeDelimiter(closer);
        closer = next;
      }
    }
    // Delimiters above the bottom that found no partner are text.
    if (bottom) {
      bottom.next = null;
      this.delimiters = bottom;
    } else this.delimiters = null;
  }

  // --- Links and images ---

  private openBracket(at: number, end: number, isImage: boolean): void {
    this.appendLiteral(at, end);
    if (at > this.lastCloseBracket) return;
    const valueStart = this.buffer.length + at - this.literalRunStart;
    this.brackets.push({ isImage, textStart: end, previousPiece: this.tail, valueStart, previousDelimiter: this.delimiters });
  }

  private closeBracket(at: number): number {
    const opener = this.brackets[this.brackets.length - 1];
    if (!opener) {
      this.appendLiteral(at, at + 1);
      return at + 1;
    }
    if (!opener.isImage && this.brackets.length - 1 < this.inactiveBelow) {
      this.dropBracket();
      this.appendLiteral(at, at + 1);
      return at + 1;
    }
    const target = this.inlineTarget(at + 1) ?? this.referenceTarget(opener, at);
    if (!target) {
      this.dropBracket();
      this.appendLiteral(at, at + 1);
      return at + 1;
    }
    if (this.taken) this.takeLink(this.taken, opener, at, target.end);
    this.flush();
    const first = this.splitAt(opener);
    this.processEmphasis(opener.previousDelimiter);
    const children = this.collect(first, null);
    // Drop everything after the opener; the link or image takes its place.
    const before = first.prev;
    if (before) before.next = null;
    else this.head = null;
    this.tail = before;
    const node: LinkNode | ImageNode = opener.isImage
      ? { type: "image", url: target.url, title: target.title, alt: plainText(children), description: children }
      : { type: "link", url: target.url, title: target.title, children };
    this.append(node);
    this.brackets.pop();
    if (!opener.isImage) this.inactiveBelow = this.brackets.length;
    else this.inactiveBelow = Math.min(this.inactiveBelow, this.brackets.length);
    return target.end;
  }

  /** Notes the brackets and the address of a link, or all of an image: its description is plain text. */
  private takeLink(taken: Stretch[], opener: Bracket, closeAt: number, end: number): void {
    const start = opener.textStart - (opener.isImage ? 2 : 1);
    if (opener.isImage) {
      // What was noted since the image opened is inside it.
      while (taken.length > 0 && taken.at(-1)!.start >= start) taken.pop();
      taken.push({ start, end });
    } else taken.push({ start, end: opener.textStart }, { start: closeAt, end });
  }

  /** Pops the last bracket, which formed no link: it stays in the text as written. */
  private dropBracket(): void {
    this.brackets.pop();
    this.inactiveBelow = Math.min(this.inactiveBelow, this.brackets.length);
  }

  /** Takes `opener` out of the text piece that holds it, and returns the piece of the text after it. */
  private splitAt(opener: Bracket): Piece {
    const { previousPiece, valueStart, textStart } = opener;
    const holder = (previousPiece ? previousPiece.next : this.head)!;
    const node = holder.node as PendingText;
    const length = opener.isImage ? 2 : 1;
    const first = this.insertAfter(holder, { type: "pendingText", value: node.value.slice(valueStart + length), rawStart: textStart, rawEnd: node.rawEnd });
    node.value = node.value.slice(0, valueStart);
    node.rawEnd = textStart - length;
    if (valueStart === 0) this.remove(holder);
    return first;
  }

  /** An inline link's destination and title, `(…)` right after the `]` at `at - 1`. */
  private inlineTarget(at: number): { url: string; title: string | null; end: number } | null {
    const text = this.text;
    if (text.charCodeAt(at) !== 40) return null;
    let i = skipSpace(text, at + 1);
    let url = "";
    if (text.charCodeAt(i) !== 41) {
      const destination = readDestination(text, i);
      if (!destination) return null;
      url = destination.url;
      const afterDestination = destination.end;
      i = skipSpace(text, afterDestination);
      const closer = i > afterDestination ? titleCloser(text.charCodeAt(i)) : 0;
      if (closer) {
        const close = this.titleClose(i + 1, closer);
        if (close < 0) return null;
        const title = unescapeTitle(text.slice(i + 1, close));
        i = skipSpace(text, close + 1);
        return text.charCodeAt(i) === 41 ? { url, title, end: i + 1 } : null;
      }
    }
    return text.charCodeAt(i) === 41 ? { url, title: null, end: i + 1 } : null;
  }

  /** `text.lastIndexOf(needle)`, computed once per needle. */
  private lastIndexOf(needle: string): number {
    this.lastIndexes ??= new Map();
    let last = this.lastIndexes.get(needle);
    if (last === undefined) this.lastIndexes.set(needle, (last = this.text.lastIndexOf(needle)));
    return last;
  }

  /** The closer of a title that opens before `from`, or a negative number; fails fast when no closer is left in the text. */
  private titleClose(from: number, closer: number): number {
    const char = String.fromCharCode(closer);
    const last = this.lastIndexOf(char);
    if (last < from) return -1;
    return scanTitle(this.text, from, closer);
  }

  /** A reference link's definition: full (`[text][label]`), collapsed (`[text][]`) or shortcut (`[text]`). */
  private referenceTarget(opener: Bracket, at: number): { url: string; title: string | null; end: number } | null {
    const definitions = this.options.definitions;
    if (definitions.size === 0) return null;
    const text = this.text;
    let label: string | null = null;
    let end = at + 1;
    if (text.charCodeAt(at + 1) === 91) {
      const close = this.labelClose(at + 1);
      if (close !== -1) {
        end = close + 1;
        if (close > at + 2) label = text.slice(at + 2, close);
        else label = this.bracketText(opener.textStart, at);
        if (label === null) return null;
        const definition = definitions.get(normalizeLabel(this.options.labelAsWritten?.(label) ?? label));
        return definition ? { url: definition.url, title: definition.title, end } : null;
      }
    }
    label = this.bracketText(opener.textStart, at);
    if (label === null) return null;
    const definition = definitions.get(normalizeLabel(this.options.labelAsWritten?.(label) ?? label));
    return definition ? { url: definition.url, title: definition.title, end: at + 1 } : null;
  }

  /** The text from `start` to `end` when it can be a link label: at most 999 characters, no unescaped brackets, not blank. */
  private bracketText(start: number, end: number): string | null {
    if (end - start > 999 || end <= start) return null;
    if (!this.bracketCounts) {
      const text = this.text;
      const counts = new Int32Array(text.length + 1);
      let count = 0;
      for (let i = 0; i < text.length; i++) {
        counts[i] = count;
        const code = text.charCodeAt(i);
        if (code === 92 && isAsciiPunctuation(text.charCodeAt(i + 1))) {
          counts[i + 1] = count;
          i++;
        } else if (code === 91 || code === 93) count++;
      }
      counts[text.length] = count;
      this.bracketCounts = counts;
    }
    if (this.bracketCounts[end]! - this.bracketCounts[start]! > 0) return null;
    const label = this.text.slice(start, end);
    return /[^ \t\n]/.test(label) ? label : null;
  }

  /** The `]` that closes a link label opened by the `[` at `at`, or -1. Reads at most 1000 characters. */
  private labelClose(at: number): number {
    const text = this.text;
    let hasContent = false;
    for (let i = at + 1; i < text.length && i - at <= 1000; i++) {
      const code = text.charCodeAt(i);
      if (code === 92 && isAsciiPunctuation(text.charCodeAt(i + 1))) {
        i++;
        hasContent = true;
      } else if (code === 91) return -1;
      else if (code === 93) return i - at - 1 > 999 || (!hasContent && i > at + 1) ? -1 : i;
      else if (code !== 32 && code !== 9 && code !== 10) hasContent = true;
    }
    return -1;
  }

  // --- Autolinks and raw HTML ---

  private autolink(at: number): number {
    const text = this.text;
    let i = at + 1;
    if (isAsciiLetter(text.charCodeAt(i))) {
      // A URI: scheme of 2–32 characters, `:`, then no spaces, controls, `<` or `>`.
      let j = i + 1;
      while (j - i < 32 && (isAsciiLetter(text.charCodeAt(j)) || isDigit(text.charCodeAt(j)) || text.charCodeAt(j) === 43 || text.charCodeAt(j) === 46 || text.charCodeAt(j) === 45)) j++;
      if (j - i >= 2 && text.charCodeAt(j) === 58) {
        let k = j + 1;
        for (; k < text.length; k++) {
          const code = text.charCodeAt(k);
          if (code === 62) {
            const url = text.slice(i, k);
            this.appendAutolink(url, url);
            return k + 1;
          }
          if (code <= 32 || code === 60 || code === 127) break;
        }
      }
    }
    // An email address.
    let j = i;
    while (j < text.length && isEmailLocalChar(text.charCodeAt(j))) j++;
    if (j === i || text.charCodeAt(j) !== 64) return 0;
    let k = j + 1;
    for (;;) {
      const labelStart = k;
      while (k - labelStart < 63 && (isAsciiLetter(text.charCodeAt(k)) || isDigit(text.charCodeAt(k)) || text.charCodeAt(k) === 45)) k++;
      if (k === labelStart || text.charCodeAt(labelStart) === 45 || text.charCodeAt(k - 1) === 45) return 0;
      if (text.charCodeAt(k) === 46) {
        k++;
        continue;
      }
      if (text.charCodeAt(k) !== 62) return 0;
      const address = text.slice(i, k);
      this.appendAutolink(`mailto:${address}`, address);
      return k + 1;
    }
  }

  private appendAutolink(url: string, label: string): void {
    this.flush();
    this.append({ type: "link", url, title: null, children: [{ type: "text", value: label, raw: label }] });
  }

  private rawHtml(at: number): number {
    const end = this.htmlTagEnd(at);
    if (end <= 0) return 0;
    this.flush();
    this.append({ type: "html", value: this.text.slice(at, end) });
    return end;
  }

  /** The index of `needle` at or after `from`, answered without a scan when the text holds none there. */
  private indexAfter(needle: string, from: number): number {
    const last = this.lastIndexOf(needle);
    return last < from ? -1 : this.text.indexOf(needle, from);
  }

  /** Where the HTML tag (CommonMark's grammar) that starts at `at` ends, or -1. */
  private htmlTagEnd(at: number): number {
    const text = this.text;
    const next = text.charCodeAt(at + 1);
    if (next === 33 /* ! */) {
      if (text.startsWith("<!--", at)) {
        if (text.startsWith(">", at + 4)) return at + 5;
        if (text.startsWith("->", at + 4)) return at + 6;
        const close = this.indexAfter("-->", at + 4);
        return close === -1 ? -1 : close + 3;
      }
      if (text.startsWith("<![CDATA[", at)) {
        const close = this.indexAfter("]]>", at + 9);
        return close === -1 ? -1 : close + 3;
      }
      if (isAsciiLetter(text.charCodeAt(at + 2))) {
        const close = this.indexAfter(">", at + 2);
        return close === -1 ? -1 : close + 1;
      }
      return -1;
    }
    if (next === 63 /* ? */) {
      const close = this.indexAfter("?>", at + 2);
      return close === -1 ? -1 : close + 2;
    }
    if (next === 47 /* / */) {
      let i = at + 2;
      if (!isAsciiLetter(text.charCodeAt(i))) return -1;
      while (isTagNameChar(text.charCodeAt(i))) i++;
      i = skipSpace(text, i);
      return text.charCodeAt(i) === 62 ? i + 1 : -1;
    }
    if (!isAsciiLetter(next)) return -1;
    let i = at + 2;
    while (isTagNameChar(text.charCodeAt(i))) i++;
    return this.attributesEnd(i);
  }

  /**
   * Where a tag ends when its attributes start at `from`: past `>` or `/>`, or -1. Results are kept
   * per position, so attempts from different `<` that reach the same attribute start share the rest.
   */
  private attributesEnd(from: number): number {
    const text = this.text;
    const visited: number[] = [];
    let result = -1;
    let i = from;
    for (;;) {
      const known = this.attributeMemo?.get(i);
      if (known !== undefined) {
        result = known;
        break;
      }
      visited.push(i);
      const afterSpace = skipSpace(text, i);
      const code = text.charCodeAt(afterSpace);
      if (code === 62) {
        result = afterSpace + 1;
        break;
      }
      if (code === 47) {
        result = text.charCodeAt(afterSpace + 1) === 62 ? afterSpace + 2 : -1;
        break;
      }
      if (afterSpace === i || !isAttributeNameStart(code)) break;
      let j = afterSpace + 1;
      while (isAttributeNameChar(text.charCodeAt(j))) j++;
      const beforeEquals = skipSpace(text, j);
      if (text.charCodeAt(beforeEquals) !== 61) {
        i = j;
        continue;
      }
      const valueStart = skipSpace(text, beforeEquals + 1);
      const quote = text.charCodeAt(valueStart);
      if (quote === 34 || quote === 39) {
        const close = this.indexAfter(quote === 34 ? '"' : "'", valueStart + 1);
        if (close === -1) break;
        i = close + 1;
      } else {
        let k = valueStart;
        while (k < text.length && !isUnquotedValueStop(text.charCodeAt(k))) k++;
        if (k === valueStart) break;
        i = k;
      }
    }
    this.attributeMemo ??= new Map();
    for (const at of visited) this.attributeMemo.set(at, result);
    return result;
  }
}

const isDigit = (code: number): boolean => code >= 48 && code <= 57;

/** Characters an email autolink's local part may hold. */
function isEmailLocalChar(code: number): boolean {
  return isAsciiLetter(code) || isDigit(code) || (code < 128 && ".!#$%&'*+/=?^_`{|}~-".includes(String.fromCharCode(code)));
}

function skipLeadingSpace(text: string, at: number): number {
  let i = at;
  while (isSpaceOrTab(text.charCodeAt(i))) i++;
  return i;
}

function unescapeTitle(title: string): string {
  // Titles read escapes and references like destinations do.
  let out = "";
  let from = 0;
  for (let i = 0; i < title.length; i++) {
    const code = title.charCodeAt(i);
    if (code === 92 && isAsciiPunctuation(title.charCodeAt(i + 1))) {
      out += title.slice(from, i);
      from = i + 1;
      i++;
    } else if (code === 38) {
      const reference = readCharacterReference(title, i);
      if (reference) {
        out += title.slice(from, i) + reference.value;
        from = reference.end;
        i = reference.end - 1;
      }
    }
  }
  return out + title.slice(from);
}

/** The plain text of inlines, as an image's alt text: text, code and HTML as written, nested content included. */
export function plainText(nodes: readonly PhrasingNode[]): string {
  let out = "";
  const stack: PhrasingNode[] = [...nodes].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === "text" || node.type === "inlineCode" || node.type === "html") out += node.value;
    else if (node.type === "image") out += node.alt;
    else if ("children" in node) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return out;
}

// --- GFM extended autolinks ---

const isAlphanumeric = (code: number): boolean => isAsciiLetter(code) || isDigit(code);

/** Text nodes, outside links, with bare URLs and email addresses turned into links. */
function withAutolinkLiterals(nodes: PhrasingNode[]): PhrasingNode[] {
  const out: PhrasingNode[] = [];
  let previous = -1;
  for (const node of nodes) {
    if (node.type === "text") {
      for (const piece of autolinkLiterals(node, previous)) out.push(piece);
      previous = node.value.length ? node.value.charCodeAt(node.value.length - 1) : previous;
      continue;
    }
    if (node.type === "emphasis" || node.type === "strong" || node.type === "delete") {
      out.push({ ...node, children: withAutolinkLiterals(node.children) });
      previous = 42;
      continue;
    }
    out.push(node);
    previous = 0;
  }
  return out;
}

/** A run of characters a domain may hold, up to the first one that ends it. */
interface DomainRun {
  start: number;
  end: number;
  /** Where its last period, the period before that and its last `_` are; -1 for none. */
  lastPeriod: number;
  periodBeforeLast: number;
  lastUnderscore: number;
}

/** Reads the domain characters from `start`. */
function readDomainRun(text: string, start: number): DomainRun {
  const run: DomainRun = { start, end: start, lastPeriod: -1, periodBeforeLast: -1, lastUnderscore: -1 };
  let i = start;
  for (; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 46) {
      if (!isAlphanumericOrDomainChar(text.charCodeAt(i + 1))) break;
      run.periodBeforeLast = run.lastPeriod;
      run.lastPeriod = i;
    } else if (code === 95) run.lastUnderscore = i;
    else if (!isAlphanumeric(code) && code !== 45 && code < 128) break;
    else if (code >= 128 && !/\p{L}|\p{N}/u.test(String.fromCodePoint(code))) break;
  }
  run.end = i;
  return run;
}

/** Where the domain that starts at `at`, inside `run`, ends, when it is valid (a period, no `_` in its last two segments), or -1. */
function domainEnd(run: DomainRun, at: number): number {
  if (run.lastPeriod < at) return -1;
  return run.lastUnderscore >= Math.max(at, run.periodBeforeLast + 1) ? -1 : run.end;
}

const isAlphanumericOrDomainChar = (code: number): boolean => isAlphanumeric(code) || code === 45 || code === 95 || code >= 128;

/** Where a URL's path ends, after the trailing punctuation and unbalanced `)` rules. */
function pathEnd(text: string, from: number): number {
  let end = from;
  // How many more `)` than `(` the path holds, kept up to date as its end is trimmed.
  let unopened = 0;
  for (; end < text.length; end++) {
    const code = text.charCodeAt(end);
    if (isWhitespaceCode(code) || code === 60) break;
    if (code === 40) unopened--;
    else if (code === 41) unopened++;
  }
  for (;;) {
    const code = text.charCodeAt(end - 1);
    if (end > from && "?!.,:*_~".includes(text[end - 1]!)) {
      end--;
      continue;
    }
    if (end > from && code === 59 /* ; */) {
      let k = end - 2;
      while (k >= from && isAlphanumeric(text.charCodeAt(k))) k--;
      if (k >= from && k < end - 2 && text.charCodeAt(k) === 38) {
        end = k;
        continue;
      }
    }
    if (end > from && code === 41 && unopened > 0) {
      unopened--;
      end--;
      continue;
    }
    return end;
  }
}

function autolinkLiterals(node: TextNode, previous: number): PhrasingNode[] {
  const text = node.value;
  const out: PhrasingNode[] = [];
  let from = 0;
  const push = (start: number, end: number, url: string): void => {
    if (start > from) out.push({ type: "text", value: text.slice(from, start), raw: text.slice(from, start) });
    const label = text.slice(start, end);
    out.push({ type: "link", url, title: null, children: [{ type: "text", value: label, raw: label }] });
    from = end;
  };
  // Starts in the same run of domain characters share one read of it: `_` can come before a domain
  // and be part of one, so a run may hold many starts.
  let run: DomainRun | undefined;
  const domainEndFrom = (start: number): number => {
    if (!run || start < run.start || start >= run.end) run = readDomainRun(text, start);
    return domainEnd(run, start);
  };
  for (let i = 0; i < text.length; i++) {
    const before = i === 0 ? previous : text.charCodeAt(i - 1);
    const isBoundary = before === -1 || isWhitespaceCode(before) || before === 42 || before === 95 || before === 126 || before === 40;
    const lower = text.slice(i, i + 8).toLowerCase();
    if (isBoundary && lower.startsWith("www.")) {
      const domain = domainEndFrom(i);
      if (domain !== -1) {
        const end = pathEnd(text, domain);
        push(i, end, `http://${text.slice(i, end)}`);
        i = end - 1;
        continue;
      }
    }
    if (isBoundary) {
      const scheme = /^(?:https?|ftp):\/\//i.exec(text.slice(i, i + 8))?.[0];
      if (scheme) {
        const domain = domainEndFrom(i + scheme.length);
        if (domain !== -1) {
          const end = pathEnd(text, domain);
          push(i, end, text.slice(i, end));
          i = end - 1;
          continue;
        }
      }
    }
    if (text.charCodeAt(i) === 64 /* @ */ && i > from) {
      let start = i;
      while (start > from && isEmailChar(text.charCodeAt(start - 1))) start--;
      if (start === i) continue;
      let end = i + 1;
      let dots = 0;
      while (end < text.length) {
        const code = text.charCodeAt(end);
        if (isAlphanumeric(code) || code === 45 || code === 95) end++;
        else if (code === 46 && isAlphanumeric(text.charCodeAt(end + 1))) {
          dots++;
          end++;
        } else break;
      }
      const last = text.charCodeAt(end - 1);
      if (dots === 0 || last === 45 || last === 95) continue;
      push(start, end, `mailto:${text.slice(start, end)}`);
      i = end - 1;
    }
  }
  if (from === 0) return [node];
  if (from < text.length) out.push({ type: "text", value: text.slice(from), raw: text.slice(from) });
  return out;
}

const isEmailChar = (code: number): boolean => isAlphanumeric(code) || code === 46 || code === 45 || code === 95 || code === 43;
