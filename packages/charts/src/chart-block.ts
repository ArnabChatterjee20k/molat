// The chart block: a CSV and a chart spec stored in the document, drawn by <molat-chart>.

import { defineBlock, fail, findBlock, findPlace, ok } from "@molat/engine";
import type { AttrSpec, Block, Doc, JsonValue } from "@molat/engine";
import { type ChartDataFile, chartDataFileAttr, isChartDataFile, parseChartDataFile } from "./data-file.ts";
import { ChartError } from "./error.ts";
import { readCsv, writeCsv } from "./csv.ts";
import { renderChart } from "./render.ts";
import { chartSourceAttr, isChartSource, isChartUrlSource, parseChartSource, parseChartSourceInput, readChartSource } from "./source.ts";
import type { ChartSource } from "./source.ts";
import { parseChartSpec } from "./spec.ts";
import { suggestChart } from "./suggest.ts";

/** Most characters of CSV a chart block keeps inline. Larger data is kept in an uploaded file (`file`). */
export const MAX_INLINE_CSV_LENGTH = 262_144;

/** Data for the slash menu's "Chart": monthly revenue and costs, which suggestChart draws as a line chart. */
export const SAMPLE_CSV = ["Month,Revenue,Costs", "2024-01,42000,30000", "2024-02,43500,30800", "2024-03,47200,31500", "2024-04,46100,32300", "2024-05,51800,33000", "2024-06,54300,34100"].join("\n");

const isPlainRecord = (value: JsonValue): boolean => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether the spec is one parseChartSpec accepts. Unknown fields are kept as written, within its size limits. */
function isChartSpec(value: JsonValue): boolean {
  if (!isPlainRecord(value)) return false;
  try {
    parseChartSpec(value);
    return true;
  } catch (error) {
    if (error instanceof ChartError) return false;
    throw error;
  }
}

/**
 * The CSV and spec a command was given, checked: the CSV reads, the spec is accepted (the best
 * suggestion for the data when none is given), and the chart can be drawn from the two. The CSV
 * comes back in writeCsv's normal form (line feeds, a closing line feed), the form the Markdown
 * fence writes, so a chart saved as Markdown and read again keeps the same attrs.
 */
function readChartInput(command: string, csv: unknown, given: unknown, hasHeader: boolean | "auto" = "auto"): { csv: string; spec: JsonValue } | ReturnType<typeof fail> {
  if (typeof csv !== "string") return fail("invalid_arguments", `${command}: csv must be text.`, "Pass { csv: \"a,b\\n1,2\" }.");
  if (csv.length > MAX_INLINE_CSV_LENGTH) {
    return fail("invalid_arguments", `${command}: the CSV is ${csv.length} characters; a chart block keeps at most ${MAX_INLINE_CSV_LENGTH}.`, "Pass a smaller CSV.");
  }
  try {
    const table = readCsv(csv, { header: hasHeader });
    const chosen = given === undefined ? suggestChart(table, { limit: 1 })[0]!.spec : parseChartSpec(given);
    renderChart(table, chosen);
    const normal = writeCsv(table, { newline: "\n" });
    if (normal.length > MAX_INLINE_CSV_LENGTH) {
      return fail("invalid_arguments", `${command}: the CSV is ${normal.length} characters once written out; a chart block keeps at most ${MAX_INLINE_CSV_LENGTH}.`, "Pass a smaller CSV.");
    }
    return { csv: normal, spec: JSON.parse(JSON.stringify(chosen)) as JsonValue };
  } catch (error) {
    if (error instanceof ChartError) return fail("invalid_arguments", `${command}: ${error.message}`, "Pass a CSV with a header row and a spec that follows the chart spec and names columns of the CSV.");
    throw error;
  }
}

const chartAttrSpecs: Readonly<Record<string, AttrSpec>> = {
  spec: { validate: isChartSpec },
  csv: { validate: (value) => typeof value === "string" && value.length <= MAX_INLINE_CSV_LENGTH },
  // Optional: what the chart follows. For a table block of the document, `csv` holds the data as of the last edit of the
  // chart; for a URL, the data the server read last.
  source: { default: null, validate: (value) => value === null || isChartSource(value) },
  // Optional: an uploaded CSV file that holds the data when it is above the inline cap. `csv` is then empty and the chart fetches the file.
  file: { default: null, validate: (value) => value === null || isChartDataFile(value) },
};

/** The data file a command was given and the spec for it, checked: the spec is read, but not against the data, which is in the file. */
function readFileInput(command: string, given: unknown, spec: unknown): { file: ChartDataFile; spec: JsonValue } | ReturnType<typeof fail> {
  try {
    const file = parseChartDataFile(given);
    if (spec === undefined) return fail("invalid_arguments", `${command}: a chart drawn from a file needs a spec.`, "Pass spec: the chart spec; the data is read from the file when the chart is drawn.");
    return { file, spec: JSON.parse(JSON.stringify(parseChartSpec(spec))) as JsonValue };
  } catch (error) {
    if (error instanceof ChartError) return fail("invalid_arguments", `${command}: ${error.message}`, "Pass file: { url: an http(s) address of a CSV file, name? } and a spec that follows the chart spec.");
    throw error;
  }
}

/**
 * The CSV a chart's source gives now, for the block's stored data, or the failure of the command
 * that asked for it. A source that names no table or one that cannot be drawn from is refused.
 */
function readSourceInput(command: string, doc: Doc, given: unknown): { source: ChartSource; csv: string } | ReturnType<typeof fail> {
  let source: ChartSource;
  try {
    source = parseChartSourceInput(given);
  } catch (error) {
    if (error instanceof ChartError) return fail("invalid_arguments", `${command}: ${error.message}`, "Pass source: { tableId: the id of a table block, columns?: header names }.");
    throw error;
  }
  // Reading an address takes a server; a command runs at once.
  if (isChartUrlSource(source)) return fail("invalid_arguments", `${command}: a chart that follows a URL is made by the server.`, "Use the server's create_chart or update_chart tool, or pass a table: source: { tableId }.");
  const state = readChartSource(doc, source);
  if (state.status === "missing") return fail("block_not_found", `${command}: no table block "${source.tableId.slice(0, 100)}".`, "Pass source.tableId: the id of a table block.");
  if (state.status === "invalid") return fail("invalid_arguments", `${command}: ${state.message}`, "Pass a table whose first row names its columns, and columns that are in that row.");
  return { source, csv: writeCsv(state.table, { newline: "\n" }) };
}

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function titleOf(block: Block): string {
  const title = (block.attrs?.spec as { title?: unknown } | undefined)?.title;
  return typeof title === "string" && title.trim() !== "" ? title : "Chart";
}

/**
 * The chart block, for `createEditor({ blocks })`, `mountView(..., { customBlocks })` and the
 * writers. Stored as `{ type: "chart", attrs: { spec, csv, source?, file? } }` and shown by `<molat-chart>`
 * (it registers itself when @molat/elements is imported). In HTML it is the chart's data table;
 * in text formats, its title.
 */
export const chartBlock = defineBlock({
  type: "chart",
  spec: { kind: "atom", attrs: chartAttrSpecs },
  element: "molat-chart",
  toHTML: (block) => {
    try {
      const { spec, csv } = block.attrs as { spec: JsonValue; csv: string };
      // Stored data always starts with a header row.
      return renderChart(readCsv(csv, { header: true }), spec).table;
    } catch {
      // A block read without the schema may hold anything: write its title instead of failing the export.
      return `<p>${escapeHtml(titleOf(block))}</p>`;
    }
  },
  toInlines: (block) => [{ text: titleOf(block) }],
  menu: { label: "Chart", keywords: ["graph", "plot", "csv", "data", "bar", "line", "pie"], icon: "▤", command: "insertChart", args: { sample: true } },
  commands: {
    /**
     * Inserts a chart after the block holding the selection (or after `after`, a block id).
     * Pass `csv` (at most MAX_INLINE_CSV_LENGTH characters) and optionally `spec`; without a
     * spec the best suggestion for the data is used. `sample: true` uses SAMPLE_CSV. The spec
     * must fit the data: a column it names must exist, and so on. Pass `source`
     * ({ tableId, columns? }) instead of `csv` to draw from a table block of the document; the
     * chart then follows that table (see readChartSource). Pass `file` ({ url, name? }) and a
     * `spec` instead of `csv` for data above the cap: it is kept in an uploaded CSV file that
     * the chart fetches when it is drawn, so the spec is not checked against the data here.
     */
    insertChart: (context, args) => {
      let csv = args.sample === true && args.csv === undefined ? SAMPLE_CSV : args.csv;
      let source: ChartSource | undefined;
      let fileInput: { file: ChartDataFile; spec: JsonValue } | undefined;
      if (args.file !== undefined) {
        if (args.csv !== undefined || args.source !== undefined || args.sample === true) return fail("invalid_arguments", "insertChart: pass csv, source or file, not more than one.", "Leave out csv and source to draw from the file.");
        const read = readFileInput("insertChart", args.file, args.spec);
        if ("error" in read) return read;
        fileInput = read;
      }
      if (args.source !== undefined) {
        if (args.csv !== undefined) return fail("invalid_arguments", "insertChart: pass csv or source, not both.", "Leave out csv to draw from the source table.");
        const read = readSourceInput("insertChart", context.doc, args.source);
        if ("error" in read) return read;
        ({ source, csv } = read);
      }
      const checked = fileInput ? { csv: "", spec: fileInput.spec } : readChartInput("insertChart", csv, args.spec, source ? true : "auto");
      if ("error" in checked) return checked;
      const { spec } = checked;
      const selection = context.selection;
      const anchor = typeof args.after === "string" ? args.after : selection.kind === "text" ? selection.head.blockId : selection.blockIds[selection.blockIds.length - 1];
      if (anchor === undefined || !findBlock(context.doc, anchor)) return fail("block_not_found", `insertChart: no block "${String(anchor)}".`, "Pass after: the id of an existing block.");
      const place = findPlace(context.doc, anchor)!;
      const id = context.createBlockId();
      return ok({
        ops: [{ type: "insert_block", parentId: place.parentId, index: place.index + 1, block: { id, type: "chart", attrs: { spec, csv: checked.csv, ...(source ? { source: chartSourceAttr(source) } : {}), ...(fileInput ? { file: chartDataFileAttr(fileInput.file) } : {}) } } }],
        selectionAfter: { kind: "blocks", blockIds: [id] },
      });
    },
    /**
     * Changes a chart's data and spec in one step (one undo). `blockId` is the chart (the selected
     * one when left out); `csv`, `spec` and `source` each keep the block's current value when left
     * out. The spec must fit the data, as for insertChart. `source` ({ tableId, columns? }) links the
     * chart to a table block and stores that table's data now; `source: null` unlinks it and keeps
     * the data. Giving `csv` also unlinks the chart. A chart that stays linked takes the table's
     * current data when the table can be read, else keeps the data it has. `file` ({ url, name? })
     * makes the data an uploaded CSV file (see insertChart); a chart that has a file keeps it
     * unless `csv`, `source` or `file: null` (with `csv`) replaces it. A chart that follows a URL keeps
     * following it, with the data it has, unless `csv`, `source` or `file` replaces it.
     */
    updateChart: (context, args) => {
      const selection = context.selection;
      const id = typeof args.blockId === "string" ? args.blockId : selection.kind === "blocks" && selection.blockIds.length === 1 ? selection.blockIds[0] : undefined;
      const block = id === undefined ? undefined : findBlock(context.doc, id);
      if (!block || block.type !== "chart") return fail("block_not_found", `updateChart: no chart block "${String(id)}".`, "Pass blockId: the id of a chart block, or select one.");
      const current = block.attrs as { spec?: JsonValue; csv?: string; source?: JsonValue; file?: JsonValue } | undefined;
      if (args.source !== undefined && args.source !== null && args.csv !== undefined) return fail("invalid_arguments", "updateChart: pass csv or source, not both.", "Leave out csv to draw from the source table.");
      if (args.file !== undefined && args.file !== null && (args.csv !== undefined || (args.source !== undefined && args.source !== null))) return fail("invalid_arguments", "updateChart: pass csv, source or file, not more than one.", "Leave out csv and source to draw from the file.");
      if (args.file === null && args.csv === undefined && current?.file !== undefined && current.file !== null) return fail("invalid_arguments", "updateChart: file: null needs csv, since the data is in the file.", "Pass csv together with file: null.");
      // The chart draws from a file when it is given one, or has one and nothing else replaces it.
      const keptFile = current?.file !== undefined && current.file !== null && isChartDataFile(current.file) ? parseChartDataFile(current.file) : undefined;
      const usesFile = args.file !== undefined && args.file !== null ? true : keptFile !== undefined && args.file === undefined && args.csv === undefined && (args.source === undefined || args.source === null);
      if (usesFile) {
        const read = readFileInput("updateChart", args.file !== undefined && args.file !== null ? args.file : keptFile, args.spec === undefined ? current?.spec : args.spec);
        if ("error" in read) return read;
        const attrs: Record<string, JsonValue> = { ...block.attrs, spec: read.spec, csv: "", file: chartDataFileAttr(read.file) };
        delete attrs.source;
        return ok({ ops: [{ type: "set_block", blockId: block.id, attrs }] });
      }
      let source: ChartSource | undefined;
      let data: unknown = args.csv === undefined ? current?.csv : args.csv;
      let isStoredAsIs = args.csv === undefined;
      if (args.source !== undefined && args.source !== null) {
        const read = readSourceInput("updateChart", context.doc, args.source);
        if ("error" in read) return read;
        ({ source, csv: data } = read);
        isStoredAsIs = false;
      } else if (args.source === undefined && args.csv === undefined && current?.source !== undefined && isChartSource(current.source)) {
        // A chart that stays linked takes what its table says now, when the table can be read.
        source = parseChartSource(current.source);
        const state = isChartUrlSource(source) ? undefined : readChartSource(context.doc, source);
        if (state?.status === "ok") {
          data = writeCsv(state.table, { newline: "\n" });
          isStoredAsIs = false;
        }
      }
      // Data the call did not change, and data read from a table, always start with a header row.
      const checked = readChartInput("updateChart", data, args.spec === undefined ? current?.spec : args.spec, source || isStoredAsIs ? true : "auto");
      if ("error" in checked) return checked;
      // Data the call didn't change is kept as stored, so changing only the spec doesn't rewrite the CSV.
      const csv = isStoredAsIs && typeof current?.csv === "string" ? current.csv : checked.csv;
      const attrs: Record<string, JsonValue> = { ...block.attrs, spec: checked.spec, csv };
      if (source) attrs.source = chartSourceAttr(source);
      else delete attrs.source;
      // New data replaces the file.
      delete attrs.file;
      return ok({ ops: [{ type: "set_block", blockId: block.id, attrs }] });
    },
  },
});
