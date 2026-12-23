// TeX in Markdown: `$…$` in a line of text and `$$` around a block. The rule for `$…$` is Pandoc's (its
// `tex_math_dollars` extension), which leaves prices alone: "$5 and $10" is text.

/** A stretch of text, `end` excluded. */
export interface Stretch {
  readonly start: number;
  readonly end: number;
}

/**
 * Finds `$…$` in `text`. The answer for a `$` is where its TeX ends (after the closing `$`), or -1 when it is only a
 * dollar sign. The opening `$` has something other than space right after it, the closing one something other than
 * space right before it and no digit after it, and only the next `$` can close. Neither may be part of `$$`, and the
 * TeX holds no backtick. Links, tags and review marks are read first: a `$` in one of `taken` (in order, asked for when
 * there may be a formula) is a dollar sign, and no TeX runs into one. Ask from the start of the text to its end.
 */
export function mathSpansIn(text: string, findTaken: () => readonly Stretch[]): (at: number) => number {
  let taken: readonly Stretch[] | undefined;
  let next = 0;
  return (at) => {
    const end = mathSpanEnd(text, at);
    if (end === -1) return -1;
    taken ??= findTaken();
    while (next < taken.length && taken[next]!.end <= at) next++;
    return next < taken.length && taken[next]!.start < end ? -1 : end;
  };
}

function mathSpanEnd(text: string, at: number): number {
  const first = text[at + 1];
  if (first === undefined || first === "$" || /\s/.test(first)) return -1;
  let close = at + 1;
  while (close < text.length && text[close] !== "$" && text[close] !== "`") close += text[close] === "\\" ? 2 : 1;
  if (text[close] !== "$" || /\s/.test(text[close - 1]!) || /[0-9$]/.test(text[close + 1] ?? "")) return -1;
  return close + 1;
}

/**
 * Whether the TeX in a line of `text` is read at `starts` and nowhere else, for text whose every `<` opens a tag of the
 * writer's and that has no link, code, bare address or review markup. Null when only reading it can tell: a `$$` at its
 * start can open a block. Costs far less than reading it.
 */
export function hasMathOnlyAt(starts: readonly number[], text: string): boolean | null {
  if (/^[ \t]*\$\$/.test(text)) return null;
  const endOf = mathSpansIn(text, () => Array.from(text.matchAll(/<[^>]*>/g), ({ 0: tag, index }) => ({ start: index, end: index + tag.length })));
  let found = 0;
  for (let at = nextDollar(text, 0); at !== -1; ) {
    let end = endOf(at);
    if (end !== -1) {
      if (starts[found++] !== at) return false;
    } else for (end = at + 1; text[end] === "$"; ) end++;
    at = nextDollar(text, end);
  }
  return found === starts.length;
}

/** The first `$` from `from` that no backslash escapes, or -1. */
function nextDollar(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 36) return i;
    if (code === 92) i++;
  }
  return -1;
}

/** What could join text far after it, such as the block's id comment, into a comment, a tag, a link or a review mark. */
const opensMarkup = /<(?:[!?]|[A-Za-z][^<>]*=\s*["'])|\]\(|\{(?:\+\+|--|==|>>)|(?:\+\+|--|==|<<)\}/;

/** `tex` as `$…$` with `next` (the character after it) taken into account, or null when that would not read back in any text. */
export function writeMathSpan(tex: string, next: string | undefined): string | null {
  const span = `$${tex}$`;
  return !/[\n\r\0]/.test(tex) && !opensMarkup.test(tex) && mathSpanEnd(span + (next ?? ""), 0) === span.length ? span : null;
}

/**
 * What a `$$` at `line[at]` opens: a "whole" block of TeX with the `$$` at the very end of the line, one that is still
 * "open" (a block only when a later line closes it), or null, plain text.
 */
export function mathBlockOpening(line: string, at: number, isInParagraph: boolean): "whole" | "open" | null {
  if (!line.startsWith("$$", at)) return null;
  const rest = line.slice(at + 2).trimEnd();
  if (isOtherMarkup(rest)) return null;
  const next = rest.indexOf("$$");
  if (next === -1) return !isInParagraph || rest === "" ? "open" : null;
  return next === rest.length - 2 && rest.slice(0, -2).trim() !== "" ? "whole" : null;
}

/** What a line of TeX never has: a block's id at its end, as in a file saved with ids, or the end of a suggestion or comment. */
function isOtherMarkup(line: string): boolean {
  if (line.includes("<<}")) return true;
  // The comment at the end starts somewhere after the `>` before it: looked for once, not from every `<!--` in the line.
  return line.endsWith("-->") && /<!-- (?:b:|block:|suggestion)/.test(line.slice(line.lastIndexOf(">", line.length - 2) + 1));
}

/** Whether no TeX has a line like `line` from `at`, so no `$$` is closed past it: a code fence starts there, or it has other markup. */
export const endsMathSearch = (line: string, at: number): boolean => line.startsWith("```", at) || line.startsWith("~~~", at) || isOtherMarkup(line.trimEnd());

const mayOpenBlock = /^(?:[ \t>*+-]|\d{1,9}[.)])*\$\$/;

/** Whether `line` can hold a `$$` that a later line closes, wherever it stands. */
export function mayOpenMath(line: string): boolean {
  return mayOpenBlock.test(line);
}

/** Whether `line` settles if a `$$` before it is closed: it ends in `$$`, or it is blank, which no TeX goes past. */
export function settlesMath(line: string): boolean {
  const end = line.trimEnd();
  return end === "" || end.endsWith("$$");
}

/** The lines of `tex` between two `$$` lines, or null when a block of TeX would not read back as exactly `tex`. */
export function writeMathBlock(tex: string): string[] | null {
  if (tex === "" || tex !== tex.trim() || /[\r\0]/.test(tex)) return null;
  const lines = tex.split("\n");
  return lines.some((line) => line.trim() === "" || endsMathSearch(line, line.search(/[^ \t]/)) || line.trimEnd().endsWith("$$")) ? null : ["$$", ...lines, "$$"];
}
