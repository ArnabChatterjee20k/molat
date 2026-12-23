// What the chart tools of the MCP endpoint do before an edit: turn a CSV (or a table block) and a spec into the
// attrs of a chart block, or give the charts of a removed table its last data. Every input here is untrusted text from an agent; the charts package caps and checks it.
import { agentBlockOf, agentLimits, blockHash, findBlock, type AgentBlock, type AgentEditResult, type Attrs, type Block, type Doc, type JsonValue, type Operation, type Result } from "@molat/engine";
import { ChartError, chartSourceAttr, type ChartTableSource, keptChartData, MAX_INLINE_CSV_LENGTH, parseChartSpec, readChartSource, readCsv, readTableBlockCells, renderChart, suggestChart, type Table, writeCsv, writeCsvRows } from "@molat/charts";

/** The attrs of a chart block. */
export interface ChartAttrs {
  readonly csv: string;
  readonly spec: JsonValue;
  /** Present for a chart that follows a table block or a URL. */
  readonly source?: JsonValue;
}

/** CSV text in the form a chart stores (`writeCsv`'s, with line feeds), and the table it holds. Throws a `ChartError` when it cannot be read or is too large. */
export function storedCsv(csv: string, header: boolean | "auto"): { csv: string; table: Table } {
  // Size before parsing, so text past the cap is never scanned.
  if (csv.length > MAX_INLINE_CSV_LENGTH) throw new ChartError("input_too_large", `The CSV is ${csv.length} characters; a chart keeps at most ${MAX_INLINE_CSV_LENGTH}.`);
  const normal = writeCsv(readCsv(csv, { header, limits: { maxLength: MAX_INLINE_CSV_LENGTH } }), { newline: "\n" });
  if (normal.length > MAX_INLINE_CSV_LENGTH) throw new ChartError("input_too_large", `The CSV is ${normal.length} characters in normal form; a chart keeps at most ${MAX_INLINE_CSV_LENGTH}.`);
  // The normal form always starts with a header row, so it is read as one: years over numbers stay names.
  return { csv: normal, table: readCsv(normal, { header: true, limits: { maxLength: MAX_INLINE_CSV_LENGTH } }) };
}

/**
 * The attrs for a chart drawn from CSV text and an optional spec (the best suggestion for the data when none is
 * given). The CSV is stored in `writeCsv`'s normal form with line feeds (the form the Markdown fence writes), and the chart is drawn once from what is stored, so a spec
 * that does not fit the data fails here with the charts package's own `ChartError`.
 */
export function chartAttrs(csv: string, spec: unknown, header: boolean | "auto" = "auto"): ChartAttrs {
  const { csv: normal, table } = storedCsv(csv, header);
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

/** The attrs for a chart drawn from a table block: its first row names the columns. A merged cell gives its text to the slot it starts in. */
export function chartAttrsFromTable(doc: Doc, tableId: string, spec: unknown): Result<ChartAttrs> {
  const table = findBlock(doc, tableId);
  if (!table) return { ok: false, error: { code: "block_not_found", message: `No block "${tableId.slice(0, 100)}".`, fix: "Read the document again to get current block ids." } };
  const cells = readTableBlockCells(table);
  if (!cells.ok) return cells;
  return { ok: true, value: chartAttrs(writeCsvRows(cells.value.rows), spec, cells.value.hasHeaderRow ? true : "auto") };
}

/** The attrs of a chart that follows a table block: the table's data as it is now, and the source that links them. */
export function chartAttrsFromSource(doc: Doc, source: ChartTableSource, spec: unknown): Result<ChartAttrs> {
  const state = readChartSource(doc, source);
  if (state.status === "missing") return { ok: false, error: { code: "block_not_found", message: `No table block "${source.tableId.slice(0, 100)}".`, fix: "Read the document again to get current block ids." } };
  if (state.status === "invalid") return { ok: false, error: { code: "invalid_request", message: state.message, fix: "Pass a table whose first row names its columns, and columns that are in that row." } };
  return { ok: true, value: { ...chartAttrs(writeCsv(state.table), spec, true), source: chartSourceAttr(source) } };
}

/** What an edit adds for the charts that followed the tables it removes. */
export interface ChartsKeepingData {
  readonly ops: readonly Operation[];
  /** The charts as they are after the edit, without their attrs: the data may be large, and an agent needs the hashes. */
  readonly blocks: readonly AgentBlock[];
  /** Bytes the document grows by for the charts' data, less the text the edit removes. */
  readonly growth: number;
  readonly notRefreshed: number;
}

export const noCharts: ChartsKeepingData = { ops: [], blocks: [], growth: 0, notRefreshed: 0 };

const csvBytes = (attrs: Attrs | undefined): number => (typeof attrs?.csv === "string" ? Buffer.byteLength(attrs.csv) : 0);

/** The size of the text in a block and the blocks inside it: less than the block takes in storage. */
function textBytes(block: Block): number {
  let bytes = 0;
  const stack: Block[] = [block];
  while (stack.length > 0) {
    const { content, children } = stack.pop()!;
    for (const inline of content ?? []) if ("text" in inline) bytes += Buffer.byteLength(inline.text);
    for (const child of children ?? []) stack.push(child);
  }
  return bytes;
}

/**
 * The charts that followed a table the edit removes, to be given its last data: at most `agentLimits.patchOps`, as
 * many blocks as a patch may change. Their operations go straight to the binding: applying them to the state first
 * would copy the list of sibling blocks once per chart.
 */
export function chartsKeepingData(before: Doc, edited: AgentEditResult): ChartsKeepingData {
  const removals = edited.transaction.ops.filter((op) => op.type === "remove_block");
  if (removals.length === 0) return noCharts;
  const now = edited.state.doc;
  const { ops, notRefreshed } = keptChartData(before, now, { maxCharts: agentLimits.patchOps });
  if (ops.length === 0) return { ...noCharts, notRefreshed };
  // New data takes the place of the chart's old data, and the text of the removed blocks goes.
  let growth = 0;
  const blocks = ops.map((op): AgentBlock => {
    const block = findBlock(now, op.blockId)!;
    const { attrs: _attrs, ...view } = agentBlockOf(now, op.blockId)!;
    growth += csvBytes(op.attrs) - csvBytes(block.attrs);
    return { ...view, hash: blockHash({ ...block, attrs: op.attrs }) };
  });
  for (const op of removals) if (op.removed) growth -= textBytes(op.removed.block);
  return { ops, blocks, growth: Math.max(0, growth), notRefreshed };
}
