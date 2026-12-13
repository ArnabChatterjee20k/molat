// What the chart tools of the MCP endpoint do before an edit: turn a CSV (or a table block) and a spec into the
// attrs of a chart block. Every input here is untrusted text from an agent; the charts package caps and checks it.
import { findBlock, tableGrid, type Block, type Doc, type JsonValue, type Result } from "@molat/engine";
import { ChartError, DEFAULT_CSV_LIMITS, MAX_INLINE_CSV_LENGTH, parseChartSpec, readCsv, renderChart, suggestChart, writeCsv, writeCsvRows } from "@molat/charts";

/** The attrs of a chart block. */
export interface ChartAttrs {
  readonly csv: string;
  readonly spec: JsonValue;
}

/** Longest text one table cell may hold: the CSV reader's own limit. */
const maxCellTextLength = DEFAULT_CSV_LIMITS.maxCellLength;

/**
 * The attrs for a chart drawn from CSV text and an optional spec (the best suggestion for the data when none is
 * given). The CSV is stored in `writeCsv`'s normal form, and the chart is drawn once from what is stored, so a spec
 * that does not fit the data fails here with the charts package's own `ChartError`.
 */
export function chartAttrs(csv: string, spec: unknown, header: boolean | "auto" = "auto"): ChartAttrs {
  // Size before parsing, so text past the cap is never scanned.
  if (csv.length > MAX_INLINE_CSV_LENGTH) throw new ChartError("input_too_large", `The CSV is ${csv.length} characters; a chart keeps at most ${MAX_INLINE_CSV_LENGTH}.`);
  const normal = writeCsv(readCsv(csv, { header, limits: { maxLength: MAX_INLINE_CSV_LENGTH } }));
  if (normal.length > MAX_INLINE_CSV_LENGTH) throw new ChartError("input_too_large", `The CSV is ${normal.length} characters in normal form; a chart keeps at most ${MAX_INLINE_CSV_LENGTH}.`);
  const table = readCsv(normal, { limits: { maxLength: MAX_INLINE_CSV_LENGTH } });
  let chosen;
  if (spec === undefined) {
    const best = suggestChart(table, { limit: 1 })[0];
    if (!best) throw new ChartError("invalid_spec", "No chart fits this data; pass a spec.");
    chosen = best.spec;
  } else {
    chosen = parseChartSpec(spec);
  }
  renderChart(table, chosen);
  return { csv: normal, spec: JSON.parse(JSON.stringify(chosen)) as JsonValue };
}

/** The text of a cell: the text of its blocks in document order, one space between blocks. Throws `cell_too_large` rather than cut it. */
function cellText(cell: Block): string {
  const parts: string[] = [];
  let length = 0;
  // Explicit stack, last child first, so blocks are visited in document order whatever the nesting.
  const stack: Block[] = [cell];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.content) {
      const text = block.content.map((inline) => ("text" in inline ? inline.text : "")).join("");
      parts.push(text);
      length += text.length + 1;
      if (length - 1 > maxCellTextLength) throw new ChartError("cell_too_large", `A table cell holds more than ${maxCellTextLength} characters; a chart cannot take it.`);
    }
    const children = block.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  const text = parts.filter((part) => part !== "").join(" ");
  if (text.length > maxCellTextLength) throw new ChartError("cell_too_large", `A table cell holds more than ${maxCellTextLength} characters; a chart cannot take it.`);
  return text;
}

/** The attrs for a chart drawn from a table block: its first row names the columns. A merged cell gives its text to the slot it starts in. */
export function chartAttrsFromTable(doc: Doc, tableId: string, spec: unknown): Result<ChartAttrs> {
  const table = findBlock(doc, tableId);
  if (!table) return { ok: false, error: { code: "block_not_found", message: `No block "${tableId.slice(0, 100)}".`, fix: "Read the document again to get current block ids." } };
  const grid = tableGrid(table);
  if (!grid.ok) return grid;
  const { rows, columnCount } = grid.value;
  if (rows.length * columnCount > MAX_INLINE_CSV_LENGTH) {
    throw new ChartError("input_too_large", `The table has ${rows.length * columnCount} cells; a chart keeps at most ${MAX_INLINE_CSV_LENGTH} characters of CSV.`);
  }
  const text: string[][] = rows.map(() => new Array<string>(columnCount).fill(""));
  let budget = MAX_INLINE_CSV_LENGTH;
  for (const placed of grid.value.cells) {
    const value = cellText(placed.block);
    budget -= value.length;
    if (budget < 0) throw new ChartError("input_too_large", `The table holds more than ${MAX_INLINE_CSV_LENGTH} characters; a chart keeps at most that much CSV.`);
    text[placed.row]![placed.column] = value;
  }
  const first = rows[0]?.children ?? [];
  const isHeaderRow = rows[0]?.attrs?.header === true || (first.length > 0 && first.every((cell) => cell.type === "table_header"));
  return { ok: true, value: chartAttrs(writeCsvRows(text), spec, isHeaderRow ? true : "auto") };
}
