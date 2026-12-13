// The chart block: a CSV and a chart spec stored in the document, drawn by <molat-chart>.

import { defineBlock, fail, findBlock, findPlace, ok } from "@molat/engine";
import type { AttrSpec, Block, JsonValue } from "@molat/engine";
import { ChartError } from "./error.ts";
import { readCsv, writeCsv } from "./csv.ts";
import { renderChart } from "./render.ts";
import { parseChartSpec } from "./spec.ts";
import { suggestChart } from "./suggest.ts";

/** Most characters of CSV a chart block keeps inline. Larger data is a later step (attachments). */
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
function readChartInput(command: string, csv: unknown, given: unknown): { csv: string; spec: JsonValue } | ReturnType<typeof fail> {
  if (typeof csv !== "string") return fail("invalid_arguments", `${command}: csv must be text.`, "Pass { csv: \"a,b\\n1,2\" }.");
  if (csv.length > MAX_INLINE_CSV_LENGTH) {
    return fail("invalid_arguments", `${command}: the CSV is ${csv.length} characters; a chart block keeps at most ${MAX_INLINE_CSV_LENGTH}.`, "Pass a smaller CSV.");
  }
  try {
    const table = readCsv(csv);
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
};

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function titleOf(block: Block): string {
  const title = (block.attrs?.spec as { title?: unknown } | undefined)?.title;
  return typeof title === "string" && title.trim() !== "" ? title : "Chart";
}

/**
 * The chart block, for `createEditor({ blocks })`, `mountView(..., { customBlocks })` and the
 * writers. Stored as `{ type: "chart", attrs: { spec, csv } }` and shown by `<molat-chart>`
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
      return renderChart(readCsv(csv), spec).table;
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
     * must fit the data: a column it names must exist, and so on.
     */
    insertChart: (context, args) => {
      const csv = args.sample === true && args.csv === undefined ? SAMPLE_CSV : args.csv;
      const checked = readChartInput("insertChart", csv, args.spec);
      if ("error" in checked) return checked;
      const { spec } = checked;
      const selection = context.selection;
      const anchor = typeof args.after === "string" ? args.after : selection.kind === "text" ? selection.head.blockId : selection.blockIds[selection.blockIds.length - 1];
      if (anchor === undefined || !findBlock(context.doc, anchor)) return fail("block_not_found", `insertChart: no block "${String(anchor)}".`, "Pass after: the id of an existing block.");
      const place = findPlace(context.doc, anchor)!;
      const id = context.createBlockId();
      return ok({
        ops: [{ type: "insert_block", parentId: place.parentId, index: place.index + 1, block: { id, type: "chart", attrs: { spec, csv: checked.csv } } }],
        selectionAfter: { kind: "blocks", blockIds: [id] },
      });
    },
    /**
     * Changes a chart's data and spec in one step (one undo). `blockId` is the chart (the selected
     * one when left out); `csv` and `spec` each keep the block's current value when left out. The
     * spec must fit the data, as for insertChart.
     */
    updateChart: (context, args) => {
      const selection = context.selection;
      const id = typeof args.blockId === "string" ? args.blockId : selection.kind === "blocks" && selection.blockIds.length === 1 ? selection.blockIds[0] : undefined;
      const block = id === undefined ? undefined : findBlock(context.doc, id);
      if (!block || block.type !== "chart") return fail("block_not_found", `updateChart: no chart block "${String(id)}".`, "Pass blockId: the id of a chart block, or select one.");
      const current = block.attrs as { spec?: JsonValue; csv?: string } | undefined;
      const checked = readChartInput("updateChart", args.csv === undefined ? current?.csv : args.csv, args.spec === undefined ? current?.spec : args.spec);
      if ("error" in checked) return checked;
      // Data the call didn't change is kept as stored, so changing only the spec doesn't rewrite the CSV.
      const csv = args.csv === undefined && typeof current?.csv === "string" ? current.csv : checked.csv;
      return ok({ ops: [{ type: "set_block", blockId: block.id, attrs: { ...block.attrs, spec: checked.spec, csv } }] });
    },
  },
});
