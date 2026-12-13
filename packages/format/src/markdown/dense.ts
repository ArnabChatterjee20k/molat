// Linear checks run on Markdown before micromark parses it, for the inputs micromark is slow on.
// Each one either fails early or backslash-escapes characters, and every escape keeps the text the
// same: an escaped character reads as itself.
//
// - Nesting: a line that opens more than maxDepth / 2 containers (`- - - …`, `> > > …`) is a
//   `too_deep` error before parsing. micromark is quadratic in containers opened on one line.
// - Emphasis: micromark pairs `*`, `_` and `~` delimiters in time quadratic in how many one
//   paragraph holds. Past `maxDelimiters` in one paragraph, heading or table row, those characters
//   are escaped, so they read as literal text instead of emphasis. The writer never writes that many
//   (it switches to HTML tags first), so Molat's own Markdown always reads back exactly.
// - HTML openers: micromark rescans to the end of a paragraph for each `<!--`, `<?`, `<!X`,
//   `<![CDATA[` or `<tag` that never closes. Those read as text whatever happens, so escaping them
//   changes nothing but the time. Molat's writer escapes a literal `<` itself.
//
// - Review markup: `{++ ++}`, `{-- --}` and `{== ==}` spans with their `{>>…<<}` suffix (see
//   review-markup.ts) are found here too, outside code, HTML and escapes, and each opener and closer
//   is set aside like a tag, so micromark never sees the suffix text.
//
// The exact pass reads block structure only (linear), then scans each paragraph, heading and table
// row's text left to right the way micromark's inline reader does for code spans and HTML.
import { parse, postprocess, preprocess } from "micromark";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import { maxDepth, tooDeep } from "../draft.ts";
import { withLinearEdits } from "./linear-edits.ts";
import { createReviewScanner, type ReviewScanner, type ReviewToken } from "./review-markup.ts";

/** The most emphasis delimiters (`*`, `_`, `~`) one paragraph, heading or table row may hold. */
export const maxDelimiters = 1000;

const isAsciiPunctuation = (char: string | undefined): boolean => !!char && /[!-/:-@[-`{-~]/.test(char);
const isDelimiter = (char: string): boolean => char === "*" || char === "_" || char === "~";

/**
 * Offsets of `*`, `_` and `~` in `text[start..end)` that no backslash escapes. Counts every such
 * character, wherever it is (code spans included): an upper bound on what micromark pairs.
 */
function delimiterOffsets(text: string, start: number, end: number, into?: number[]): number {
  let count = 0;
  for (let i = start; i < end; i++) {
    const char = text[i]!;
    if (char === "\\" && isAsciiPunctuation(text[i + 1])) {
      i++;
    } else if (isDelimiter(char)) {
      count++;
      into?.push(i);
    }
  }
  return count;
}

/** Unescaped `*`, `_` and `~` in a piece of Markdown: at least as many as the reader counts. */
export function countDelimiters(markdown: string): number {
  return delimiterOffsets(markdown, 0, markdown.length);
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

/** Below this many `<` in a run of lines, rescanning HTML openers costs little. */
export const cheapOpeners = 8;

/**
 * Whether some paragraph might hold more than maxDelimiters delimiters or cheapOpeners openers:
 * a cheap over-estimate by runs of lines that no paragraph crosses, so most documents skip the
 * exact check.
 */
// A line that is blank (inside any blockquotes), or that starts a list item or heading at most three
// spaces in (inside any blockquotes), ends the paragraph before it: such a line can never continue
// one. Further-indented look-alikes can (they are lazy continuation lines), so they don't reset.
// Tested on a line with its blockquote markers removed (afterBlockquotes).
const endsParagraph = /^(?:[ \t]*$| {0,3}(?:(?:[-+*]|1[.)])[ \t]+\S|#{1,6}(?:[ \t]|$)))/;

/**
 * Where `line`'s blockquote markers end: each is at most three spaces, `>` and one optional space,
 * read greedily left to right as micromark does. A loop, not a regex: `(?: {0,3}> ?)*` backtracks
 * exponentially on a line of many `> ` that fails to match after them.
 */
function afterBlockquotes(line: string): number {
  let end = 0;
  for (;;) {
    let at = end;
    while (at < line.length && at - end < 3 && line[at] === " ") at++;
    if (line[at] !== ">") return end;
    at++;
    if (line[at] === " ") at++;
    end = at;
  }
}

// A line that is one whole HTML comment (`<!-- … -->` at most three spaces in, inside any
// blockquotes) is an HTML block: it interrupts any paragraph and ends on that line, so it holds no
// paragraph text. Fallback blocks are written as such lines.
const commentLine = /^ {0,3}<!--/;

export function mayBeDense(text: string): boolean {
  let delimiters = 0;
  let openers = 0;
  let lineStart = 0;
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    const fullLine = text.slice(lineStart, lineEnd);
    const line = fullLine.slice(afterBlockquotes(fullLine));
    const comment = commentLine.exec(line);
    if (comment && line.includes("-->", comment[0].length)) {
      delimiters = 0;
      openers = 0;
      lineStart = lineEnd + 1;
      continue;
    }
    if (endsParagraph.test(line)) {
      delimiters = 0;
      openers = 0;
    }
    for (let i = lineStart; i < lineEnd; i++) {
      const char = text[i]!;
      if (char === "\\") i++;
      else if (isDelimiter(char)) delimiters++;
      else if (char === "<") openers++;
    }
    if (delimiters > maxDelimiters || openers > cheapOpeners) return true;
    lineStart = lineEnd + 1;
  }
  return false;
}

/** Tokens inside a paragraph that are not its text: container prefixes, a task item's checkbox. */
const notText = new Set(["linePrefix", "blockQuotePrefix", "listItemIndent", "taskListCheck"]);

/** One paragraph, heading or table cell's text, as micromark's inline reader sees it. */
interface InlineText {
  body: string;
  /**
   * Where each piece of `body` came from: piece `i` starts at `bodyStarts[i]` in `body` and at
   * `sourceStarts[i]` in the document, and runs on unbroken to the next piece.
   */
  bodyStarts: number[];
  sourceStarts: number[];
}

/** The document offset of `body[at]`. */
function sourceOf({ bodyStarts, sourceStarts }: InlineText, at: number): number {
  let low = 0;
  let high = bodyStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (bodyStarts[mid]! <= at) low = mid;
    else high = mid - 1;
  }
  return sourceStarts[low]! + at - bodyStarts[low]!;
}

/**
 * Reads block structure only (no inline constructs, so linear) and
 * returns the text of every paragraph, heading and table row.
 * A table row is one unit made of its cells.
 */
export function readBlocks(text: string): InlineText[][] {
  return readBlockText(text).units;
}

/** readBlocks, and whether the document defines any link reference. */
function readBlockText(text: string): { units: InlineText[][]; hasDefinitions: boolean } {
  const parser = parse({ extensions: [gfmTable(), gfmTaskListItem()] });
  // Block structure never depends on inline constructs, so text keeps only line endings: each line
  // of a paragraph stays one `data` token instead of one per character a construct could start at.
  const { text: inline } = parser.constructs;
  parser.constructs.text = { [-5]: inline[-5], [-4]: inline[-4], [-3]: inline[-3] };
  // Nor is the text of a paragraph, heading or table cell read at all: each line of it stays the one
  // `chunkText` token the flow and content readers made, instead of going through the text reader
  // character by character. Its line prefixes are dropped below, as the text reader would.
  for (const kind of ["flow", "content"] as const) parser[kind] = withoutText(parser[kind]);
  const events = withLinearEdits(() => postprocess(parser.document().write(preprocess()(text, undefined, true))));
  const units: InlineText[][] = [];
  let row: InlineText[] | undefined;
  let collecting: { depth: number; into: InlineText } | undefined;
  let depth = 0;
  let hasDefinitions = false;
  for (const [kind, token] of events) {
    if (kind === "exit") {
      depth--;
      if (collecting && depth === collecting.depth - 1) collecting = undefined;
      if (token.type === "tableRow") row = undefined;
      continue;
    }
    const start = token.start.offset;
    const end = token.end.offset;
    if (token.type === "definition") hasDefinitions = true;
    if (collecting) {
      if (depth === collecting.depth && !notText.has(token.type)) {
        const { into } = collecting;
        let from = start;
        // After a line ending, the text reader reads spaces and tabs as a line prefix, not text.
        if (/[\n\r]$/.test(into.body)) while (from < end && (text[from] === " " || text[from] === "\t")) from++;
        if (from < end) {
          into.bodyStarts.push(into.body.length);
          into.sourceStarts.push(from);
          into.body += text.slice(from, end);
        }
      }
    } else if (token.type === "paragraph" || token.type === "atxHeadingText" || token.type === "setextHeadingText") {
      const into: InlineText = { body: "", bodyStarts: [], sourceStarts: [] };
      units.push([into]);
      collecting = { depth: depth + 1, into };
    } else if (token.type === "tableRow") units.push((row = []));
    else if (token.type === "tableContent" && row) {
      const into: InlineText = { body: "", bodyStarts: [], sourceStarts: [] };
      row.push(into);
      collecting = { depth: depth + 1, into };
    }
    depth++;
  }
  return { units, hasDefinitions };
}

type Creator = ReturnType<typeof parse>["flow"];

/**
 * `create`, with the tokenizers it makes leaving the text of what they read untokenized: once one
 * has read to the end, its tokens lose their `text` content type, so postprocess passes them by.
 */
function withoutText(create: Creator): Creator {
  return (from) => {
    const tokenizer = create(from);
    const write = tokenizer.write;
    tokenizer.write = (slice) => {
      const events = write(slice);
      for (const [kind, token] of events) if (kind === "enter" && token.contentType === "text") token.contentType = undefined;
      return events;
    };
    return tokenizer;
  };
}

// CommonMark's open and closing tag and autolink grammar, used to find where HTML a paragraph holds
// ends (so its attributes are never escaped). Sticky, and free of nested ambiguity, so linear.
const htmlTag = /<(?:[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?|\/[A-Za-z][A-Za-z0-9-]*\s*|[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/y;

/** HTML constructs that run to a fixed closer. */
const htmlRuns: readonly { open: string; close: string }[] = [
  { open: "<!--", close: "-->" },
  { open: "<?", close: "?>" },
  { open: "<![CDATA[", close: "]]>" },
];

/**
 * For each length, the starts of the backtick runs of exactly that length in `text[start..end)`,
 * with a cursor: a code span opened at `at` with `length` backticks closes at the first run of the
 * same length after it. Cursors only move forward, so all lookups in one run cost linear time.
 */
function backtickRuns(text: string, start: number, end: number): (at: number, length: number) => number {
  const runs = new Map<number, { starts: number[]; next: number }>();
  for (let i = start; i < end; i++) {
    if (text[i] !== "`") continue;
    let to = i;
    while (to < end && text[to] === "`") to++;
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

/**
 * Escapes in one paragraph, heading or table cell's text, as indexes into it: HTML openers that
 * never close, and (into `delimiters`) the `*`, `_` and `~` outside code and HTML. Linear in the
 * length of the text.
 */
function scanText(text: string, escapes: number[], delimiters: number[], tags?: { start: number; end: number }[], review?: ReviewScanner): void {
  const end = text.length;
  const lastGt = text.lastIndexOf(">");
  const lastClose = new Map(htmlRuns.map(({ close }) => [close, text.lastIndexOf(close)] as const));
  // A `<` that may start a link destination (`](<`) picks the `<…>` form, which runs to the next
  // `>` on its line and may hold escaped `<`. Escaping one there could turn a destination that fails
  // into one that reads, so those are left as they are, up to cheapOpeners of them; past that they
  // are escaped like the rest (a link that only read through them then reads as text).
  const nextStop = new Int32Array(end + 1).fill(end);
  for (let i = end - 1; i >= 0; i--) nextStop[i] = text[i] === ">" || text[i] === "\n" ? i : nextStop[i + 1]!;
  let angleEnd = -1;
  let destinationOpeners = 0;
  const escapeOpener = (at: number): void => {
    if (at <= angleEnd && ++destinationOpeners <= cheapOpeners) return;
    escapes.push(at);
  };
  const mayStartDestination = (at: number): boolean => {
    let before = at - 1;
    while (before > 0 && /[ \t\n]/.test(text[before]!)) before--;
    return text[before] === "(" && text[before - 1] === "]";
  };
  const closingRun = backtickRuns(text, 0, end);
  let linkOpened = false;
  for (let i = 0; i < end; i++) {
    const char = text[i]!;
    if (char === "\\" && isAsciiPunctuation(text[i + 1])) {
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
    if (review && (char === "{" || char === "+" || char === "-" || char === "=")) {
      i = review.scan(i);
      continue;
    }
    if (char === "(" && text[i - 1] === "]") linkOpened = true;
    if (isDelimiter(char)) delimiters.push(i);
    else if (char === "<") {
      if (i > angleEnd && mayStartDestination(i)) angleEnd = nextStop[i + 1]!;
      const run = htmlRuns.find(({ open }) => text.startsWith(open, i));
      if (run) {
        // A comment, instruction or CDATA section closes at the first closer after it, if any.
        const closeAt = lastClose.get(run.close)! >= i + 2 ? text.indexOf(run.close, i + 2) : -1;
        if (closeAt < i) escapeOpener(i);
        else i = closeAt + run.close.length - 1;
        continue;
      }
      const next = text[i + 1];
      const isDeclaration = next === "!" && /[A-Za-z]/.test(text[i + 2] ?? "");
      if (!isDeclaration && !/[A-Za-z/]/.test(next ?? "")) continue;
      if (lastGt < i) {
        escapeOpener(i);
        continue;
      }
      if (isDeclaration) {
        // A declaration runs to the first `>`.
        i = text.indexOf(">", i);
        continue;
      }
      htmlTag.lastIndex = i;
      const tag = htmlTag.exec(text);
      if (tag && i + tag[0].length <= end) {
        // After a `](`, a tag's spaces, quotes or parens may decide where a link destination or
        // title ends, so only tags without them are set aside there.
        const mayEndLink = linkOpened && /[ \t"'()]/.test(tag[0]);
        if (tags && i > angleEnd && !mayEndLink && plainTag.test(tag[0]) && !/^<img[ \t/>]/i.test(tag[0])) tags.push({ start: i, end: i + tag[0].length });
        i += tag[0].length - 1;
      }
    }
  }
}

/**
 * An open or closing tag on one line, as micromark reads one (spaces and tabs only), not an
 * autolink. Anchored and run on one htmlTag match at a time.
 */
const plainTag = /^<(?:[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t\n"'=<>`]+|'[^'\n]*'|"[^"\n]*"))?)*[ \t]*\/?|\/[A-Za-z][A-Za-z0-9-]*[ \t]*)>$/;

/** What stands in for a set-aside tag: its own private-use character between two of these. */
export const tagMark = "\u2E2E";

/** What a stand-in stands for: an inline HTML tag, or an opener or closer of review markup. */
export type SetAside = string | ReviewToken;

/**
 * The set-aside tags in `text`, in order: where each stand-in starts and ends, and its tag.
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

/**
 * `text` with the escapes described at the top of this file. Text that needs none comes back as is.
 * `always` skips the cheap check that lets most documents through untouched (for tests).
 */
export function escapeDenseDelimiters(text: string, always = false): string {
  return escapeDenseMarkdown(text, always, false, false).text;
}

/**
 * escapeDenseDelimiters, and with `setAsideTags`, each inline tag of a paragraph, heading or table
 * cell holding more than cheapOpeners of them replaced by a stand-in (see setAsideTagsIn), so micromark
 * reads that run as one piece of text instead of one token per tag. `tags` maps each stand-in back
 * to its tag. A stand-in is punctuation at both ends, like a tag's `<` and `>`, so emphasis around
 * it reads the same. Tags are left in place when the document defines link references (a tag in a
 * reference label must match its definition), where a link destination may start, and after a
 * `](` when they hold spaces, quotes or parens.
 *
 * With `setAsideReview`, the openers and closers of review markup (review-markup.ts) are replaced
 * by stand-ins too, each pair with its own, whatever the document holds: they are not Markdown, so
 * micromark must not read their suffix text. A stand-in in a link destination, title or alt text is
 * put back as the text it replaced.
 */
export function escapeDenseMarkdown(text: string, always = false, setAsideTags = true, setAsideReview = true): { text: string; tags: ReadonlyMap<string, SetAside> } {
  const tags = new Map<string, SetAside>();
  const hasReviewSuffix = setAsideReview && text.includes("{>>");
  if (!always && !hasReviewSuffix && !mayBeDense(text)) return { text, tags };
  const { units, hasDefinitions } = readBlockText(text);
  const edits: { at: number; end: number; insert: string }[] = [];
  const standInOf = new Map<string, string>();
  // Code points are looked for only when a stand-in is needed.
  let nextCodePoint: (() => number | undefined) | undefined;
  const standIn = (): number | undefined => (nextCodePoint ??= unusedCodePoints(text))();
  const canSetAsideTags = setAsideTags && !hasDefinitions;
  let pairCount = 0;
  for (const unit of units) {
    const delimiters: number[] = [];
    for (const piece of unit) {
      const { body } = piece;
      const found: number[] = [];
      const unitDelimiters: number[] = [];
      const unitTags: { start: number; end: number }[] = [];
      const review = hasReviewSuffix ? createReviewScanner(body) : undefined;
      scanText(body, found, unitDelimiters, canSetAsideTags ? unitTags : undefined, review);
      for (const at of found) {
        const offset = sourceOf(piece, at);
        edits.push({ at: offset, end: offset, insert: "\\" });
      }
      for (const at of unitDelimiters) delimiters.push(sourceOf(piece, at));
      for (const pair of review?.pairs ?? []) {
        const openFrom = sourceOf(piece, pair.openAt);
        const closeFrom = sourceOf(piece, pair.closeAt);
        // A token split by a container prefix cannot happen on one line, but a split one stays text.
        if (sourceOf(piece, pair.openEnd - 1) - openFrom !== pair.openEnd - 1 - pair.openAt) continue;
        if (sourceOf(piece, pair.closeEnd - 1) - closeFrom !== pair.closeEnd - 1 - pair.closeAt) continue;
        const openCode = standIn();
        const closeCode = standIn();
        if (openCode === undefined || closeCode === undefined) break;
        const name = `review:${pairCount++}`;
        const openStandIn = tagMark + String.fromCodePoint(openCode) + tagMark;
        const closeStandIn = tagMark + String.fromCodePoint(closeCode) + tagMark;
        const openEnd = openFrom + pair.openEnd - pair.openAt;
        const closeEnd = closeFrom + pair.closeEnd - pair.closeAt;
        tags.set(openStandIn, { source: text.slice(openFrom, openEnd), name, mark: pair.mark });
        tags.set(closeStandIn, { source: text.slice(closeFrom, closeEnd), name, mark: null });
        edits.push({ at: openFrom, end: openEnd, insert: openStandIn }, { at: closeFrom, end: closeEnd, insert: closeStandIn });
      }
      if (unitTags.length <= cheapOpeners) continue;
      for (const { start, end } of unitTags) {
        const from = sourceOf(piece, start);
        // A tag split by a container prefix (`> ` in a blockquote) stays.
        if (sourceOf(piece, end - 1) - from !== end - 1 - start) continue;
        const tag = text.slice(from, from + end - start);
        // The same tag written again shares its stand-in.
        let tagStandIn = standInOf.get(tag);
        if (tagStandIn === undefined) {
          const codePoint = standIn();
          if (codePoint === undefined) break;
          tagStandIn = tagMark + String.fromCodePoint(codePoint) + tagMark;
          standInOf.set(tag, tagStandIn);
          tags.set(tagStandIn, tag);
        }
        edits.push({ at: from, end: from + end - start, insert: tagStandIn });
      }
    }
    if (delimiters.length > maxDelimiters) for (const offset of delimiters) edits.push({ at: offset, end: offset, insert: "\\" });
  }
  if (!edits.length) return { text, tags };
  if (edits.some((edit, i) => i > 0 && edit.at < edits[i - 1]!.at)) edits.sort((a, b) => a.at - b.at);
  let out = "";
  let from = 0;
  for (const { at, end, insert } of edits) {
    out += text.slice(from, at) + insert;
    from = end;
  }
  return { text: out + text.slice(from), tags };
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
