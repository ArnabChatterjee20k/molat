// The report behind the slides, the file and the chart: how long the editor takes to draw a key press, as CI measured it.
import type { Block, Doc } from "@molat/engine";

/** The run the numbers come from. Update both together: `npm run bench -w @molat/playground` prints the table. */
export const benchmarkRun = "https://github.com/ArnabChatterjee20k/molat/actions/runs/51303214359";

/** 95th percentile of each key press in the EditContext mode, in milliseconds: in the middle and at the end of the document. */
const measured = [
  ["Type a character", 1.6, 1.9],
  ["Enter", 1.4, 1.5],
  ["Backspace", 1.7, 2],
  ["Join two blocks", 2.6, 2.9],
] as const;

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const cell = (id: string, column: string, text: string): Block => ({ id, type: "table_cell", attrs: { column }, children: [paragraph(`${id}t`, text)] });
const columns = ["key", "middle", "end"];

const table: Block = {
  id: "latency",
  type: "table",
  children: [
    ...columns.map((id): Block => ({ id, type: "table_column", ...(id === "key" ? {} : { attrs: { align: "right" } }) })),
    { id: "h", type: "table_row", attrs: { header: true }, children: ["Key press", "Middle", "End"].map((text, at) => cell(`h${at}`, columns[at]!, text)) },
    ...measured.map(([name, middle, end], row): Block => ({
      id: `r${row + 1}`,
      type: "table_row",
      children: [name, String(middle), String(end)].map((text, at) => cell(`r${row + 1}${columns[at]![0]}`, columns[at]!, text)),
    })),
  ],
};

const csv = ["Key press,Middle,End", ...measured.map((row) => row.join(","))].join("\n");

export const latencyReport: Doc = {
  blocks: [
    { id: "speed", type: "heading", attrs: { level: 3 }, content: [{ text: "Typing in 200,000 words" }] },
    paragraph("speed-text", "Milliseconds of JavaScript from the key press to the drawn text, 95th percentile."),
    table,
    { id: "chart", type: "chart", attrs: { spec: { version: 1, type: "bar", x: "Key press", y: ["Middle", "End"], colors: { Middle: "#6a6e77", End: "#9a9da5" }, alt: "Milliseconds for each key press in the middle and at the end of the document" }, csv, source: { tableId: "latency" } } },
    { id: "method", type: "heading", attrs: { level: 3 }, content: [{ text: "How it was measured" }] },
    {
      id: "method-list",
      type: "bullet_list",
      children: [
        { id: "m1", type: "list_item", children: [paragraph("m1-text", "200,046 words in 7,217 blocks, in Chromium 160.")] },
        { id: "m2", type: "list_item", children: [paragraph("m2-text", "100 presses of each key, 50 for Enter and joins, on a GitHub Actions runner on 23 December 2026.")] },
        { id: "m3", type: "list_item", children: [{ id: "m3-text", type: "paragraph", content: [{ text: "Browser layout and paint are not included. " }, { text: "See the run", marks: [{ type: "link", attrs: { href: benchmarkRun } }] }, { text: "." }] }] },
      ],
    },
  ],
};
