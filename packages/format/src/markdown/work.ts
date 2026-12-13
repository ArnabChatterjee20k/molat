import { ReadFailure } from "../draft.ts";

/**
 * How much parsing work `fromMarkdown` accepts by default, in the units of `markdownWork`. micromark
 * parses at a few microseconds per line, list item, table cell or emphasis, link or code mark,
 * so this is about 150 ms on a development machine and a quiet CI runner takes under 500 ms.
 * Plain text up to the 256 KiB length limit fits, and so do about 70 KB of prose with a link or
 * emphasis every few words and several thousand table rows.
 */
export const defaultMaxWork = 120_000;

const lineCost = 10;
const blockStartCost = 30;
const prefixCost = 5;
const delimiterCost = 8;
const characterCost = 0.1;
const tagCost = 4;

/** Characters that start or end inline constructs (emphasis, links, images, code, tags, tables, escapes). */
const isDelimiter = (code: number): boolean =>
  code === 42 /* * */ || code === 95 /* _ */ || code === 91 /* [ */ || code === 93 /* ] */ || code === 60 /* < */ ||
  code === 62 /* > */ || code === 126 /* ~ */ || code === 124 /* | */ || code === 33 /* ! */ || code === 92 /* \ */ || code === 38 /* & */ || code === 40 /* ( */ || code === 96 /* ` */;

/**
 * Whether a character can be part of what opens a line: indentation, quote and list markers
 * (`> `, `- `, `1. `, `1) `), heading and table marks. micromark tests every open container
 * against each line, so each of them costs on every line it is written on or carried over.
 */
const isLinePrefix = (code: number): boolean =>
  code === 32 || code === 9 || code === 62 || code === 45 || code === 43 || code === 42 || code === 46 || code === 41 || code === 35 || code === 61 || (code >= 48 && code <= 57);

/**
 * A cost estimate for parsing `text` with micromark, from one pass over it: every line (ended by
 * `\n`, `\r` or `\r\n`, as micromark ends them), every line that starts with something other than
 * a letter (a list marker, heading, quote, table row, fence, indentation, reference), every
 * character of the prefix of such a line (indentation and container markers), and every inline
 * delimiter. Each costs micromark a roughly fixed time, whatever the text around it, so the
 * estimate is linear in the text.
 */
export function markdownWork(text: string): number {
  let lines = 1;
  let blockStarts = 0;
  let prefixes = 0;
  let delimiters = 0;
  let isLineStart = true;
  let isPrefix = true;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) {
      if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
      lines++;
      isLineStart = true;
      isPrefix = true;
      continue;
    }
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
  return lines * lineCost + blockStarts * blockStartCost + prefixes * prefixCost + delimiters * delimiterCost + text.length * characterCost;
}

/**
 * The work of the inline tags `escapeDenseMarkdown` sets aside before micromark runs (`<b>`, `</b>`,
 * `<span ...>`): the reader still tracks each one, so each `<` of the original text costs a little.
 */
export function tagWork(original: string): number {
  let count = 0;
  for (let at = original.indexOf("<"); at !== -1; at = original.indexOf("<", at + 1)) count++;
  return count * tagCost;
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
