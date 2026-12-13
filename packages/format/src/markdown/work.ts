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
const delimiterCost = 8;
const characterCost = 0.1;

/** Characters that start or end inline constructs (emphasis, links, images, code, tags, tables, escapes). */
const isDelimiter = (code: number): boolean =>
  code === 42 /* * */ || code === 95 /* _ */ || code === 91 /* [ */ || code === 93 /* ] */ || code === 60 /* < */ ||
  code === 62 /* > */ || code === 126 /* ~ */ || code === 124 /* | */ || code === 33 /* ! */ || code === 92 /* \ */ || code === 38 /* & */ || code === 40 /* ( */ || code === 96 /* ` */;

/**
 * A cost estimate for parsing `text` with micromark, from one pass over it: every line, every line
 * that starts with something other than a letter (a list marker, heading, quote, table row, fence,
 * indentation, reference), and every inline delimiter. Each costs micromark a roughly fixed time,
 * whatever the text around it, so the estimate is linear and cannot be dodged by a shape.
 */
export function markdownWork(text: string): number {
  let lines = 1;
  let blockStarts = 0;
  let delimiters = 0;
  let isLineStart = true;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) {
      lines++;
      isLineStart = true;
      continue;
    }
    if (isDelimiter(code)) delimiters++;
    if (isLineStart && code !== 32) {
      isLineStart = false;
      const isLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code > 127;
      if (!isLetter && code !== 13) blockStarts++;
    }
  }
  return lines * lineCost + blockStarts * blockStartCost + delimiters * delimiterCost + text.length * characterCost;
}

/** Stops the read with `too_large` when `text` is more parsing work than `maxWork` allows. */
export function checkMarkdownWork(text: string, maxWork: number): void {
  if (maxWork === Number.POSITIVE_INFINITY) return;
  const work = markdownWork(text);
  if (work <= maxWork) return;
  throw new ReadFailure({
    code: "too_large",
    message: `The Markdown has too many lines, list items, table cells or emphasis and link marks to read at once (work ${Math.round(work)}; the limit is ${maxWork}).`,
    fix: "Send the document in smaller parts, or raise the maxWork read option.",
    details: { work: Math.round(work), maxWork },
  });
}
