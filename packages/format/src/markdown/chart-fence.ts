// The chart block as a fenced block in Markdown: the opening fence names `chart`, the first line inside is
// `JSON.stringify(spec)` and the rest is the data as CSV (`writeCsv`). The reader takes text from anyone: it caps
// the spec's size and nesting before parsing it and reads the CSV with the charts package's own limits.
import { ChartError, MAX_INLINE_CSV_LENGTH, parseChartSpec, readCsv, readCsvRows, writeCsv } from "@molat/charts";
import type { Attrs, Block, JsonValue } from "@molat/engine";
import { hasAttrs } from "../inline.ts";

/** The language that opens a chart fence. */
export const chartFenceLanguage = "chart";

/** The longest spec line the reader parses, in characters; parseChartSpec refuses longer specs too. */
const maxSpecLength = 65_536;
/** The deepest the spec's JSON may nest; the reader counts brackets before it parses. */
const maxSpecNesting = 32;

/** The chart's attrs as the lines of its fence body, or null when the block is not a chart this fence holds exactly. */
export function chartFenceBody(block: Block): string[] | null {
  if (block.type !== "chart" || block.content || block.children || hasAttrs(block.extra)) return null;
  const attrs = block.attrs;
  if (!attrs || Object.keys(attrs).length !== 2 || typeof attrs.csv !== "string" || attrs.spec === undefined) return null;
  try {
    if (attrs.csv.length > MAX_INLINE_CSV_LENGTH) return null;
    parseChartSpec(attrs.spec);
    const spec = JSON.stringify(attrs.spec);
    const csv = writeCsv(readCsv(attrs.csv, { header: true, limits: { maxLength: MAX_INLINE_CSV_LENGTH } }), { newline: "\n" });
    // A carriage return inside a cell would read back as a line feed, and a NUL as U+FFFD: the exact attrs go in the fallback syntax.
    // The reader takes at most MAX_INLINE_CSV_LENGTH characters of CSV, and writing can add quotes and escapes.
    if (csv.includes("\r") || csv.includes("\u0000") || spec.length > maxSpecLength || csv.length > MAX_INLINE_CSV_LENGTH) return null;
    return [spec, ...csv.slice(0, -1).split("\n")];
  } catch (error) {
    if (error instanceof ChartError) return null;
    throw error;
  }
}

/** The chart's attrs from the text inside a chart fence, or null when it is not a chart (it then reads as a code block). */
export function readChartFence(body: string): Attrs | null {
  const lineEnd = body.indexOf("\n");
  if (lineEnd === -1) return null;
  const specText = body.slice(0, lineEnd);
  const csv = body.slice(lineEnd + 1);
  if (specText.length > maxSpecLength || csv.length > MAX_INLINE_CSV_LENGTH || nestsDeeperThan(specText, maxSpecNesting)) return null;
  try {
    const spec = JSON.parse(specText) as JsonValue;
    parseChartSpec(spec);
    // The reader hands over the code without its last line break, which the writer's CSV ends with.
    const text = `${csv}\n`;
    // Rows and columns within the charts package's limits; the rows become a table when the chart is drawn.
    if (readCsvRows(text, { limits: { maxLength: MAX_INLINE_CSV_LENGTH } }).length === 0) return null;
    return { spec, csv: text };
  } catch (error) {
    if (error instanceof ChartError || error instanceof SyntaxError) return null;
    throw error;
  }
}

/** Whether JSON text nests brackets deeper than `limit`, counted outside strings in one pass. */
function nestsDeeperThan(text: string, limit: number): boolean {
  let depth = 0;
  let isInString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text.charCodeAt(i);
    if (isInString) {
      if (char === 92) i++;
      else if (char === 34) isInString = false;
    } else if (char === 34) isInString = true;
    else if (char === 123 || char === 91) {
      if (++depth > limit) return true;
    } else if (char === 125 || char === 93) depth--;
  }
  return false;
}
