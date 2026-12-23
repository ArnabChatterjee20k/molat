// Limits and preparation for Markdown the reader parses.
//
// - Nesting: a line that opens more than maxDepth / 2 containers (`- - - …`, `> > > …`) is a
//   `too_deep` error before parsing.
// - Emphasis: past `maxDelimiters` `*`, `_` and `~` in one paragraph, heading or table row, those
//   characters read as literal text instead of emphasis (parse.ts applies it). The writer never
//   writes that many (it switches to HTML tags first), so Molat's own Markdown always reads back
//   exactly.
// - Review markup: `{++ ++}`, `{-- --}` and `{== ==}` spans with their `{>>…<<}` suffix (see
//   review-markup.ts) are found in each paragraph, heading and table cell's text, outside code,
//   HTML and escapes, and each opener and closer is replaced by a stand-in before the inlines are
//   read, so the Markdown reader never reads the suffix text.
import { maxDepth, tooDeep } from "../draft.ts";
import type { Definition } from "./block-parser.ts";
import { addressesIn } from "./inline-parser.ts";
import { mathSpansIn } from "./math-span.ts";
import { isAsciiPunctuation } from "./character-references.ts";
import { createReviewScanner, type ReviewToken } from "./review-markup.ts";

/** The most emphasis delimiters (`*`, `_`, `~`) one paragraph, heading or table row may hold. */
export const maxDelimiters = 1000;

const isDelimiter = (code: number): boolean => code === 42 || code === 95 || code === 126;

/** Unescaped `*`, `_` and `~` in a piece of Markdown: at least as many as the reader counts. */
export function countDelimiters(markdown: string): number {
  let count = 0;
  for (let i = 0; i < markdown.length; i++) {
    const code = markdown.charCodeAt(i);
    if (code === 92 && isAsciiPunctuation(markdown.charCodeAt(i + 1))) i++;
    else if (isDelimiter(code)) count++;
  }
  return count;
}

const containerMarker = /[ \t]{0,3}(?:>|[-+*](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$))[ \t]?/y;

/** Fails with `too_deep` when a line starts with more than maxDepth / 2 container markers. */
export function checkLineNesting(text: string): void {
  let lineStart = 0;
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    containerMarker.lastIndex = 0;
    let markers = 0;
    while (containerMarker.lastIndex < line.length && containerMarker.test(line)) {
      if (++markers > maxDepth / 2) throw tooDeep("A line of the Markdown");
    }
    lineStart = lineEnd + 1;
  }
}

// CommonMark's open and closing tag and autolink grammar, used to step over the HTML a paragraph
// holds. Sticky, and free of nested ambiguity, so linear.
const htmlTag = /<(?:[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?|\/[A-Za-z][A-Za-z0-9-]*\s*|[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/y;

/** HTML constructs that run to a fixed closer. */
const htmlRuns: readonly { open: string; close: string }[] = [
  { open: "<!--", close: "-->" },
  { open: "<?", close: "?>" },
  { open: "<![CDATA[", close: "]]>" },
];

/**
 * For each length, the starts of the backtick runs of exactly that length in `text`, with a
 * cursor: a code span opened at `at` with `length` backticks closes at the first run of the same
 * length after it. Cursors only move forward, so all lookups in one text cost linear time.
 */
function backtickRuns(text: string): (at: number, length: number) => number {
  const runs = new Map<number, { starts: number[]; next: number }>();
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "`") continue;
    let to = i;
    while (to < text.length && text[to] === "`") to++;
    let list = runs.get(to - i);
    if (!list) runs.set(to - i, (list = { starts: [], next: 0 }));
    list.starts.push(i);
    i = to - 1;
  }
  return (at, length) => {
    const list = runs.get(length);
    if (!list) return -1;
    while (list.next < list.starts.length && list.starts[list.next]! <= at) list.next++;
    return list.next < list.starts.length ? list.starts[list.next]! : -1;
  };
}

/** The review spans in one paragraph, heading or table cell's text, found outside code, HTML, escapes and (with `hasMath`) TeX. Linear. */
function reviewPairsIn(text: string, hasMath: boolean, definitions: ReadonlyMap<string, Definition>) {
  const mathSpanEnd = mathSpansIn(text, () => addressesIn(text, { definitions }));
  const review = createReviewScanner(text);
  const end = text.length;
  const lastGt = text.lastIndexOf(">");
  const lastClose = new Map(htmlRuns.map(({ close }) => [close, text.lastIndexOf(close)] as const));
  const closingRun = backtickRuns(text);
  for (let i = 0; i < end; i++) {
    const char = text[i]!;
    if (char === "\\" && isAsciiPunctuation(text.charCodeAt(i + 1))) {
      i++;
      continue;
    }
    if (char === "`") {
      // A code span runs to the next run of as many backticks; without one, the run is text.
      let to = i;
      while (to < end && text[to] === "`") to++;
      const close = closingRun(i, to - i);
      i = close === -1 ? to - 1 : close + (to - i) - 1;
      continue;
    }
    if (char === "$" && hasMath) {
      const mathEnd = mathSpanEnd(i);
      if (mathEnd !== -1) i = mathEnd - 1;
      else while (text[i + 1] === "$") i++;
      continue;
    }
    if (char === "{" || char === "+" || char === "-" || char === "=") {
      i = review.scan(i);
      continue;
    }
    if (char !== "<") continue;
    const run = htmlRuns.find(({ open }) => text.startsWith(open, i));
    if (run) {
      // A comment, instruction or CDATA section closes at the first closer after it, if any.
      const closeAt = lastClose.get(run.close)! >= i + 2 ? text.indexOf(run.close, i + 2) : -1;
      if (closeAt >= i) i = closeAt + run.close.length - 1;
      continue;
    }
    const next = text[i + 1];
    const isDeclaration = next === "!" && /[A-Za-z]/.test(text[i + 2] ?? "");
    if ((!isDeclaration && !/[A-Za-z/]/.test(next ?? "")) || lastGt < i) continue;
    if (isDeclaration) {
      // A declaration runs to the first `>`.
      i = text.indexOf(">", i);
      continue;
    }
    htmlTag.lastIndex = i;
    const tag = htmlTag.exec(text);
    if (tag) i += tag[0].length - 1;
  }
  return review.pairs;
}

/**
 * `text` with each inline HTML tag and autolink (`<b>`, `</i>`, `<span ...>`, `<https://…>`)
 * replaced by a three-character stand-in, for the work estimate: the reader tracks tags apart from
 * the Markdown around them, and `tagWork` charges for them. Linear: a tag is only tried where a
 * later `>` exists, and the grammar stops at the next `<`, quote or `>`.
 */
export function withoutInlineTags(text: string): string {
  const lastGt = text.lastIndexOf(">");
  let out = "";
  let from = 0;
  for (let at = text.indexOf("<"); at !== -1 && at < lastGt; at = text.indexOf("<", at + 1)) {
    htmlTag.lastIndex = at;
    const tag = htmlTag.exec(text);
    if (!tag) continue;
    out += text.slice(from, at) + "\uFFFC\uFFFC\uFFFC";
    from = at + tag[0].length;
    at = from - 1;
  }
  return from === 0 ? text : out + text.slice(from);
}

/** What stands in for set-aside review markup: its own private-use character between two of these. */
export const tagMark = "\u2E2E";

/** What a stand-in stands for: an opener or closer of review markup. */
export type SetAside = ReviewToken;

/**
 * The stand-ins in `text`, in order: where each starts and ends, and what it stands for.
 * Look-alikes the input wrote are text; one may share its last character with a real stand-in.
 */
export function* setAsideTagsIn<T>(text: string, tags: ReadonlyMap<string, T>): Generator<{ start: number; end: number; tag: T }> {
  // A stand-in is tagMark, one private-use character (a surrogate pair) and tagMark: 4 code units.
  for (let at = text.indexOf(tagMark); at !== -1; ) {
    const tag = text[at + 3] === tagMark ? tags.get(text.slice(at, at + 4)) : undefined;
    if (tag === undefined) at = text.indexOf(tagMark, at + 1);
    else {
      yield { start: at, end: at + 4, tag };
      at = text.indexOf(tagMark, at + 4);
    }
  }
}

/** `text` with each stand-in put back as the text it replaced. */
export function withSetAsideText(text: string, tags: ReadonlyMap<string, SetAside>): string {
  if (tags.size === 0 || !text.includes(tagMark)) return text;
  let out = "";
  let from = 0;
  for (const { start, end, tag } of setAsideTagsIn(text, tags)) {
    out += text.slice(from, start) + tag.source;
    from = end;
  }
  return out + text.slice(from);
}

/**
 * How to set review markup aside in `document`: `prepareInline` replaces each opener and closer of
 * review markup in a paragraph, heading or table cell's text by a stand-in (see setAsideTagsIn),
 * each pair with its own, and `tags` maps each stand-in back. A stand-in is punctuation at both
 * ends, so emphasis around it reads the same. A stand-in that ends up in a link destination, title
 * or alt text is put back as the text it replaced. Documents without `{>>` need nothing.
 */
export function reviewSetAside(document: string, hasMath = false): { prepareInline?: (text: string, definitions?: ReadonlyMap<string, Definition>) => string; tags: ReadonlyMap<string, SetAside> } {
  const tags = new Map<string, SetAside>();
  if (!document.includes("{>>")) return { tags };
  // Code points are looked for only when a stand-in is needed.
  let nextCodePoint: (() => number | undefined) | undefined;
  const standIn = (): string | undefined => {
    const code = (nextCodePoint ??= unusedCodePoints(document))();
    return code === undefined ? undefined : tagMark + String.fromCodePoint(code) + tagMark;
  };
  let pairCount = 0;
  const prepareInline = (text: string, definitions: ReadonlyMap<string, Definition> = new Map()): string => {
    if (!text.includes("{>>")) return text;
    const edits: { at: number; end: number; insert: string }[] = [];
    for (const pair of reviewPairsIn(text, hasMath, definitions)) {
      const open = standIn();
      const close = standIn();
      if (open === undefined || close === undefined) break;
      const name = `review:${pairCount++}`;
      tags.set(open, { source: text.slice(pair.openAt, pair.openEnd), name, mark: pair.mark });
      tags.set(close, { source: text.slice(pair.closeAt, pair.closeEnd), name, mark: null });
      edits.push({ at: pair.openAt, end: pair.openEnd, insert: open }, { at: pair.closeAt, end: pair.closeEnd, insert: close });
    }
    if (!edits.length) return text;
    edits.sort((a, b) => a.at - b.at);
    let out = "";
    let from = 0;
    for (const { at, end, insert } of edits) {
      out += text.slice(from, at) + insert;
      from = end;
    }
    return out + text.slice(from);
  };
  return { prepareInline, tags };
}

/**
 * Hands out private-use code points (planes 15 and 16) that `text` holds neither as characters nor
 * as numeric character references, so a stand-in never reads back as something the input wrote.
 */
function unusedCodePoints(text: string): () => number | undefined {
  const used = new Set<number>();
  for (const [char] of text.matchAll(/[\u{F0000}-\u{10FFFF}]/gu)) used.add(char.codePointAt(0)!);
  for (const [, decimal, hex] of text.matchAll(/&#(?:([0-9]{1,7})|[xX]([0-9a-fA-F]{1,6}));/g)) used.add(decimal ? Number(decimal) : parseInt(hex!, 16));
  let next = 0xf0000;
  return () => {
    while (next <= 0x10ffff && (used.has(next) || (next & 0xfffe) === 0xfffe)) next++;
    return next <= 0x10ffff ? next++ : undefined;
  };
}
