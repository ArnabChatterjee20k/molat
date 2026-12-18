import { ReadFailure } from "../draft.ts";

/**
 * How much parsing work `fromMarkdown` accepts by default, in the units of `markdownWork`. The
 * limit was set when micromark parsed at a few microseconds per line, list item, table cell or
 * emphasis, link or code mark (about 150 ms on a development machine); the reader that replaced it
 * (parse.ts) is several times faster, so the same limit leaves a wide margin. It is kept so that
 * what was readable stays readable and what was refused stays refused.
 * Plain text up to the 256 KiB length limit fits, and so do about 70 KB of prose with a link or
 * emphasis every few words and several thousand table rows.
 */
export const defaultMaxWork = 120_000;

const lineCost = 10;
const blockStartCost = 30;
const prefixCost = 5;
const delimiterCost = 8;
const characterCost = 0.1;
const openingTagCost = 8;
const closingTagCost = 3;

/** Characters that start or end inline constructs (emphasis, links, images, code, tags, tables, escapes). */
const isDelimiter = (code: number): boolean =>
  code === 42 /* * */ || code === 95 /* _ */ || code === 91 /* [ */ || code === 93 /* ] */ || code === 60 /* < */ ||
  code === 62 /* > */ || code === 126 /* ~ */ || code === 124 /* | */ || code === 33 /* ! */ || code === 92 /* \ */ || code === 38 /* & */ || code === 40 /* ( */ || code === 41 /* ) */ || code === 96 /* ` */;

/**
 * Whether a character can be part of what opens a line: indentation, quote and list markers
 * (`> `, `- `, `1. `, `1) `), heading and table marks. The block parser tests every open container
 * against each line, so each of them costs on every line it is written on or carried over.
 */
const isLinePrefix = (code: number): boolean =>
  code === 32 || code === 9 || code === 62 || code === 45 || code === 43 || code === 42 || code === 46 || code === 41 || code === 35 || code === 61 || (code >= 48 && code <= 57);

/** What the line itself costs inside what looks like a fenced code block: the parser has no containers to try on its text. Prefixes and delimiters are still charged. */
const fencedLineCost = 6;

/** The fence a line opens or closes: its character and length, when it starts with at least three of them after at most three spaces. */
function fenceOf(text: string, from: number, to: number): { char: number; length: number; isBare: boolean } | undefined {
  let at = from;
  while (at < to && at - from < 4 && text.charCodeAt(at) === 32) at++;
  if (at - from > 3) return undefined;
  const char = text.charCodeAt(at);
  if (char !== 96 && char !== 126) return undefined;
  let end = at;
  while (end < to && text.charCodeAt(end) === char) end++;
  if (end - at < 3) return undefined;
  let rest = end;
  while (rest < to && (text.charCodeAt(rest) === 32 || text.charCodeAt(rest) === 9)) rest++;
  return { char, length: end - at, isBare: rest === to };
}

/**
 * A cost estimate for parsing `text`, from one pass over it: every line (ended by
 * `\n`, `\r` or `\r\n`, as CommonMark ends them), every line that starts with something other than
 * a letter (a list marker, heading, quote, table row, fence, indentation, reference), every
 * character of the prefix of such a line (indentation and container markers), and every inline
 * delimiter (a hard break written as two trailing spaces counts as one). Lines after what looks like a fence opener pay a smaller line cost. Each costs the parser a roughly fixed time, whatever the text
 * around it, so the estimate is linear in the text.
 */
export function markdownWork(text: string): number {
  let lines = 0;
  let fencedLines = 0;
  let blockStarts = 0;
  let prefixes = 0;
  let delimiters = 0;
  let fence: { char: number; length: number } | undefined;
  let from = 0;
  while (from <= text.length) {
    let to = from;
    while (to < text.length && text.charCodeAt(to) !== 10 && text.charCodeAt(to) !== 13) to++;
    const next = text.charCodeAt(to) === 13 && text.charCodeAt(to + 1) === 10 ? to + 2 : to + 1;
    const edge = fenceOf(text, from, to);
    // Only the per-line base cost is discounted. The line may not really be inside a fence (an info
    // string with a backtick, an HTML block, a list item that ends), so its prefix and delimiters are
    // charged in full either way and the guess cannot hide expensive lines.
    if (fence) {
      fencedLines++;
      if (edge && edge.char === fence.char && edge.length >= fence.length && edge.isBare) fence = undefined;
    } else {
      lines++;
      if (edge) fence = edge;
    }
    let isLineStart = true;
    let isPrefix = true;
    for (let i = from; i < to; i++) {
      const code = text.charCodeAt(i);
      if (isLineStart && code !== 32 && code !== 9) {
        isLineStart = false;
        const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code > 127;
        if (!isLetter) blockStarts++;
      }
      if (isPrefix) {
        if (isLinePrefix(code)) {
          prefixes += code === 9 ? 4 : 1;
          continue;
        }
        isPrefix = false;
      }
      if (isDelimiter(code)) delimiters++;
    }
    // Two spaces before a line ending are a hard break, which costs what `\` before one does.
    if (!isLineStart && to < text.length && text.charCodeAt(to - 1) === 32 && text.charCodeAt(to - 2) === 32) delimiters++;
    from = next;
  }
  return lines * lineCost + fencedLines * fencedLineCost + blockStarts * blockStartCost + prefixes * prefixCost + delimiters * delimiterCost + text.length * characterCost;
}

/**
 * The work of the inline tags (`<b>`, `</b>`, `<span ...>`), which `markdownWork` counts over the
 * text with each tag replaced by a short stand-in (see withoutInlineTags): the reader still tracks each one, so each `<` of the original text costs a little (a closing tag, which carries no mark to open, costs less).
 */
export function tagWork(original: string): number {
  let work = 0;
  for (let at = original.indexOf("<"); at !== -1; at = original.indexOf("<", at + 1)) work += original.charCodeAt(at + 1) === 47 ? closingTagCost : openingTagCost;
  return work;
}

/** Stops the read with `too_large` when `text` is more parsing work than `maxWork` allows. */
export function checkMarkdownWork(text: string, maxWork: number, original = ""): void {
  if (maxWork === Number.POSITIVE_INFINITY) return;
  const work = markdownWork(text) + tagWork(original);
  if (work <= maxWork) return;
  throw new ReadFailure({
    code: "too_large",
    message: `The Markdown has too many lines, list items, table cells or emphasis and link marks to read at once (work ${Math.round(work)}; the limit is ${maxWork}).`,
    fix: "Send the document in smaller parts, or raise the maxWork read option.",
    details: { work: Math.round(work), maxWork },
  });
}
