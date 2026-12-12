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
// The exact pass reads block structure only (linear), then scans each paragraph, heading and table
// row's text left to right the way micromark's inline reader does for code spans and HTML.
import { parse, postprocess, preprocess } from "micromark";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import { maxDepth, tooDeep } from "../draft.ts";
import { withLinearEdits } from "./linear-edits.ts";
import { mergeData } from "./merge-data.ts";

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
  /** For each character of `body`, its offset in the document. */
  sourceOf: number[];
}

/**
 * Reads block structure only (emphasis, HTML, links and autolinks turned off, so linear) and
 * returns the text of every paragraph, heading and table row.
 * A table row is one unit made of its cells.
 */
export function readBlocks(text: string): InlineText[][] {
  const events = withLinearEdits(() =>
    postprocess(
      parse({
        extensions: [gfmTable(), gfmTaskListItem(), { disable: { null: ["attention", "htmlText", "labelStartLink", "labelStartImage", "labelEnd", "autolink"] } }, mergeData],
      })
        .document()
        .write(preprocess()(text, undefined, true)),
    ),
  );
  const units: InlineText[][] = [];
  let row: InlineText[] | undefined;
  let collecting: { depth: number; into: InlineText } | undefined;
  let depth = 0;
  for (const [kind, token] of events) {
    if (kind === "exit") {
      depth--;
      if (collecting && depth === collecting.depth - 1) collecting = undefined;
      if (token.type === "tableRow") row = undefined;
      continue;
    }
    const start = token.start.offset;
    const end = token.end.offset;
    if (collecting) {
      if (depth === collecting.depth && !notText.has(token.type)) {
        collecting.into.body += text.slice(start, end);
        for (let i = start; i < end; i++) collecting.into.sourceOf.push(i);
      }
    } else if (token.type === "paragraph" || token.type === "atxHeadingText" || token.type === "setextHeadingText") {
      const into: InlineText = { body: "", sourceOf: [] };
      units.push([into]);
      collecting = { depth: depth + 1, into };
    } else if (token.type === "tableRow") units.push((row = []));
    else if (token.type === "tableContent" && row) {
      const into: InlineText = { body: "", sourceOf: [] };
      row.push(into);
      collecting = { depth: depth + 1, into };
    }
    depth++;
  }
  return units;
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
function scanText(text: string, escapes: number[], delimiters: number[]): void {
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
      if (tag && i + tag[0].length <= end) i += tag[0].length - 1;
    }
  }
}

/**
 * `text` with the escapes described at the top of this file. Text that needs none comes back as is.
 * `always` skips the cheap check that lets most documents through untouched (for tests).
 */
export function escapeDenseDelimiters(text: string, always = false): string {
  if (!always && !mayBeDense(text)) return text;
  const units = readBlocks(text);
  const escapes: number[] = [];
  for (const unit of units) {
    const delimiters: number[] = [];
    for (const { body, sourceOf } of unit) {
      const found: number[] = [];
      const unitDelimiters: number[] = [];
      scanText(body, found, unitDelimiters);
      for (const at of found) escapes.push(sourceOf[at]!);
      for (const at of unitDelimiters) delimiters.push(sourceOf[at]!);
    }
    if (delimiters.length > maxDelimiters) for (const offset of delimiters) escapes.push(offset);
  }
  if (!escapes.length) return text;
  escapes.sort((a, b) => a - b);
  let out = "";
  let from = 0;
  for (const offset of escapes) {
    out += `${text.slice(from, offset)}\\`;
    from = offset;
  }
  return out + text.slice(from);
}
