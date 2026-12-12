// Linear checks run on Markdown before micromark parses it, for the inputs micromark is slow on.
//
// - Nesting: a line that opens more than maxDepth / 2 containers (`- - - …`, `> > > …`) is a
//   `too_deep` error before parsing. micromark is quadratic in containers opened on one line.
// - Emphasis: micromark pairs `*`, `_` and `~` delimiters in time quadratic in how many one
//   paragraph holds. Past `maxDelimiters` in one paragraph, heading or table row, those characters
//   are backslash-escaped so they read as literal text. The writer never writes that many (it
//   switches to HTML tags first), so Molat's own Markdown always reads back exactly.
import { fromMarkdown as parseMdast } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import type { Nodes } from "mdast";
import { maxDepth, tooDeep } from "../draft.ts";
import { useLinearEdits } from "./linear-edits.ts";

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

/**
 * Whether some paragraph, heading or table row might hold more than maxDelimiters delimiters: a
 * cheap over-estimate that counts by lines, so most documents skip the exact check.
 */
function mayBeDense(text: string): boolean {
  let count = 0;
  let lineStart = 0;
  while (lineStart <= text.length) {
    let lineEnd = text.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = text.length;
    const line = text.slice(lineStart, lineEnd);
    // A blank line (or only `>`) ends a paragraph; a bullet, a list item numbered 1 or a heading
    // starts a new one. Other lines may continue the paragraph, so they add to its count.
    if (/^[\s>]*$/.test(line) || /^[\s>]*(?:(?:[-+*]|1[.)])[ \t]+\S|#{1,6}(?:[ \t]|$))/.test(line)) count = 0;
    if ((count += delimiterOffsets(text, lineStart, lineEnd)) > maxDelimiters) return true;
    lineStart = lineEnd + 1;
  }
  return false;
}

/** Parses block structure and links with emphasis and strikethrough turned off: linear. */
function parseWithoutEmphasis(text: string) {
  useLinearEdits();
  return parseMdast(text, {
    extensions: [gfmTable(), gfmTaskListItem(), { disable: { null: ["attention"] } }],
    mdastExtensions: [gfmTableFromMarkdown(), gfmTaskListItemFromMarkdown()],
  });
}

/** The units micromark pairs delimiters within. Table rows count whole, which bounds their cells. */
const units = new Set(["paragraph", "heading", "tableRow"]);

/**
 * `text` with each `*`, `_` and `~` backslash-escaped in any paragraph, heading or table row that
 * holds more than maxDelimiters of them in its text. Text that has none that dense comes back as is.
 * Code spans, HTML, autolinks and link destinations are left alone (they are not text nodes);
 * image nodes count whole, since micromark also pairs delimiters in alt text.
 */
export function escapeDenseDelimiters(text: string): string {
  if (!mayBeDense(text)) return text;
  const escapes: number[] = [];
  const stack: Nodes[] = [parseWithoutEmphasis(text)];
  while (stack.length) {
    const node = stack.pop()!;
    if (!units.has(node.type)) {
      if ("children" in node) for (const child of node.children as Nodes[]) stack.push(child);
      continue;
    }
    const offsets: number[] = [];
    const inside: Nodes[] = [node];
    while (inside.length) {
      const child = inside.pop()!;
      if ((child.type === "text" || child.type === "image") && child.position) {
        delimiterOffsets(text, child.position.start.offset!, child.position.end.offset!, offsets);
      } else if ("children" in child) for (const grandchild of child.children as Nodes[]) inside.push(grandchild);
    }
    if (offsets.length > maxDelimiters) escapes.push(...offsets);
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
