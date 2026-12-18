import { describe, expect, it } from "vitest";
import type { Block, JsonValue } from "@molat/engine";
import { exportPdf, maxCharts } from "../src/index.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { doc, p, text } from "./kit.ts";
import { pageContents, readPdf } from "./read-pdf.ts";

const rows = Array.from({ length: 12 }, (_, i) => [`2024-${String(i + 1).padStart(2, "0")}`, ["North", "South", "East"][i % 3]!, ["Laptops", "Phones"][i % 2]!, String(1000 + i * 137), String(20 + ((i * 7) % 13)), String(300 + i * 41)]);
const salesCsv = ["Month,Region,Product,Sales,Units,Cost", ...rows.map((row) => row.join(","))].join("\n");

/** One spec for each chart type, over salesCsv. */
const specs: Record<string, Record<string, unknown>> = {
  column: { x: "Region", y: ["Sales"], labels: true },
  bar: { x: "Region", y: ["Units"] },
  line: { x: "Month", y: ["Sales", "Units"], caption: "Monthly." },
  area: { x: "Month", y: ["Sales"], stack: "stacked" },
  scatter: { x: "Sales", y: ["Units"], series: "Region" },
  bubble: { x: "Sales", y: ["Units"], size: "Cost" },
  pie: { x: "Region", y: ["Sales"] },
  donut: { x: "Product", y: ["Sales"] },
  histogram: { x: "Sales", bins: 5 },
  combo: { x: "Month", y: ["Sales", "Units"], lines: ["Units"] },
  kpi: { x: "Month", y: ["Sales"] },
  sparkline: { x: "Month", y: ["Sales"] },
  heatmap: { x: "Region", series: "Product", y: ["Sales"] },
  table: { x: "Region", y: ["Product", "Sales"] },
};

let counter = 0;
const chart = (spec: Record<string, unknown>, csv = salesCsv): Block => ({ id: `chart${++counter}`, type: "chart", attrs: { spec: { version: 1, ...spec } as JsonValue, csv } });

/** The first series colour of the charts package's light theme (#257de0) as the PDF writes it. */
const firstSeriesFill = "0.145 0.49 0.878 rg";

/** The faster of three timed runs after one warm-up. */
async function fastest<T>(run: () => Promise<T>): Promise<{ result: T; ms: number }> {
  let result = await run();
  let ms = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    result = await run();
    ms = Math.min(ms, performance.now() - start);
  }
  return { result, ms };
}

describe("PDF export of a chart block", () => {
  it("draws stored data whose header is only years with its header as the names", async () => {
    const bytes = await exportPdf(doc(chart({ type: "scatter", alt: "Years chart", x: "2020", y: ["2021"] }, "2020,2021\n1,2\n3,5\n")));
    expect((await readPdf(bytes)).figureAlts).toEqual(["Years chart"]);
  });

  it.each(Object.entries(specs))("draws a %s chart as vector shapes and text, tagged as a figure with its alternative text", async (type, spec) => {
    const bytes = await exportPdf(doc(p(text("Before")), chart({ type, title: `A ${type} chart`, alt: `Alt of the ${type} chart`, ...spec }), p(text("After"))));
    const read = await readPdf(bytes);
    expect(read.figureAlts).toEqual([`Alt of the ${type} chart`]);
    expect(read.text).toContain("Before");
    expect(read.text).toContain("After");
    const content = pageContents(bytes).join("\n");
    // Filled or stroked outlines, not an image.
    expect(content).toMatch(/ (f|f\*|B|B\*|S) Q/);
    expect(content).not.toContain(" Do ");
  });

  it("writes the chart's title, labels and legend as text, and its marks in the theme's colours", async () => {
    const bytes = await exportPdf(doc(chart({ type: "column", title: "Sales by region", x: "Region", y: ["Sales"], labels: true })));
    const read = await readPdf(bytes);
    expect(read.text).toContain("Sales by region");
    expect(read.text).toContain("North");
    expect(read.text).toContain("South");
    expect(pageContents(bytes)[0]).toContain(firstSeriesFill);
  });

  it("strokes a column chart's axis and gridlines", async () => {
    const bytes = await exportPdf(doc(chart({ type: "column", title: "Lines", x: "Region", y: ["Sales"] })));
    const content = pageContents(bytes)[0]!;
    // Horizontal lines (the same y at both ends) in the theme's grid grey (#e7e7e7) and axis grey (#c2c2c2).
    const horizontal = (grey: string) => [...content.matchAll(new RegExp(`${grey} ${grey} ${grey} RG [\\d.]+ w ([-\\d.]+) ([-\\d.]+) m ([-\\d.]+) \\2 l S Q`, "g"))];
    const grid = horizontal("0.906");
    const axis = horizontal("0.761");
    expect(grid.length).toBeGreaterThanOrEqual(3);
    expect(axis.length).toBeGreaterThanOrEqual(1);
    for (const line of [...grid, ...axis]) expect(Number(line[3])).toBeGreaterThan(Number(line[1]));
  });

  it("draws the arcs of a pie as curves", async () => {
    const bytes = await exportPdf(doc(chart({ type: "pie", title: "Share", x: "Region", y: ["Sales"] })));
    expect(pageContents(bytes)[0]).toMatch(/ c /);
  });

  it("is deterministic: the same document gives the same bytes", async () => {
    const input = doc(chart({ type: "line", title: "Trend", x: "Month", y: ["Sales"] }));
    expect(await exportPdf(input)).toEqual(await exportPdf(input));
  });

  it("scales a chart to the column and keeps it on one page", async () => {
    const bytes = await exportPdf(doc(chart({ type: "column", title: "Wide", x: "Region", y: ["Sales"] })), { pageSize: { width: 300, height: 400 }, margins: 40 });
    const read = await readPdf(bytes);
    expect(read.pageCount).toBe(1);
    expect(read.text).toContain("Wide");
  });

  it("writes the text of a title that holds markup as text, never as drawing", async () => {
    const title = `A <b>&"x'</text><rect width="9" height="9"/> chart`;
    const bytes = await exportPdf(doc(chart({ type: "column", title, x: "Region", y: ["Sales"] })));
    const read = await readPdf(bytes);
    expect(read.text.replace(/\s+/g, " ")).toContain(`A <b>&"x'</text><rect width="9" height="9"/>`);
  });

  it("writes a chart it cannot draw as its title", async () => {
    const bad = chart({ type: "column", title: "No such column", x: "Nope", y: ["Sales"] });
    const bytes = await exportPdf(doc(bad, chart({ type: "column", x: "Region", y: ["Sales"] }, "")));
    const read = await readPdf(bytes);
    expect(read.text).toContain("No such column");
    expect(read.text).toContain("Chart");
    expect(read.figureAlts).toEqual([]);
  });

  it("draws at most maxCharts charts and writes the rest as their title", async () => {
    const small = Array.from({ length: maxCharts + 5 }, () => chart({ type: "sparkline", title: "Tiny", x: "Month", y: ["Sales"] }));
    const read = await readPdf(await exportPdf(doc(...small)));
    expect(read.figureAlts).toHaveLength(maxCharts);
    expect(read.text.match(/Tiny/g)!.length).toBeGreaterThanOrEqual(5);
  });

  it("counts a chart's data toward the size limit", async () => {
    const huge: Block = { id: "huge", type: "chart", attrs: { spec: { version: 1, type: "column", x: "a", y: ["b"] }, csv: "a,b\n" + "x,1\n".repeat(60_000) } };
    const many = Array.from({ length: 10 }, (_, i) => ({ ...huge, id: `huge${i}` }));
    await expect(exportPdf(doc(...many))).rejects.toMatchObject({ code: "too_large" });
  });

  const budget = timeBudgetMs();
  it("exports charts of the most data a block keeps within budget", async () => {
    const line = ["Date,Value", ...Array.from({ length: 8_000 }, (_, i) => `${new Date(Date.UTC(2000, 0, 1) + i * 86_400_000).toISOString().slice(0, 10)},${(Math.sin(i / 50) * 50 + (i % 89)).toFixed(2)}`)].join("\n");
    const columns = ["Name,Value", ...Array.from({ length: 3_000 }, (_, i) => `c${i},${i % 97}`)].join("\n");
    for (const input of [chart({ type: "line", x: "Date", y: ["Value"] }, line), chart({ type: "column", x: "Name", y: ["Value"] }, columns)]) {
      const { result, ms } = await fastest(() => exportPdf(doc(input)));
      expect(result.length).toBeGreaterThan(0);
      expect(ms).toBeLessThan(budget);
    }
  });
});

const cell = (id: string, text: string, column: string, type = "table_cell"): Block => ({ id, type, attrs: { column }, children: [{ id: `${id}p`, type: "paragraph", content: [{ text }] }] });
const salesTable = (): Block => ({
  id: "t",
  type: "table",
  children: [
    { id: "tc0", type: "table_column" },
    { id: "tc1", type: "table_column" },
    ...[["Region", "Sales"], ["North", "10"], ["South", "25"]].map((row, r): Block => ({ id: `tr${r}`, type: "table_row", ...(r === 0 ? { attrs: { header: true } } : {}), children: row.map((text, c) => cell(`tr${r}c${c}`, text, `tc${c}`, r === 0 ? "table_header" : "table_cell")) })),
  ],
});

describe("PDF export of a chart that follows a table", () => {
  it("draws a chart that follows a table from the table's data as it is now", async () => {
    const linked: Block = { id: "c", type: "chart", attrs: { spec: { version: 1, type: "column", x: "Region", y: ["Sales"], title: "Linked" } as JsonValue, csv: "Region,Sales\nStale,1\n", source: { tableId: "t" } } };
    const read = await readPdf(await exportPdf(doc(salesTable(), linked)));
    expect(read.text).toContain("Linked");
    expect(read.text).toContain("South");
    expect(read.text).not.toContain("Stale");
  });

  it("checks the size with the table's data in: small linked charts over a large table are refused", async () => {
    const rows = Array.from({ length: 5_000 }, (_, r) => [`${r}`.padStart(5, "0") + "a".repeat(20), "b".repeat(25)]);
    const big: Block = {
      id: "t",
      type: "table",
      children: [
        { id: "tc0", type: "table_column" },
        { id: "tc1", type: "table_column" },
        ...[["Region", "Sales"], ...rows].map((row, r): Block => ({ id: `tr${r}`, type: "table_row", ...(r === 0 ? { attrs: { header: true } } : {}), children: row.map((text, c) => cell(`tr${r}c${c}`, text, `tc${c}`, r === 0 ? "table_header" : "table_cell")) })),
      ],
    };
    const linked = (i: number): Block => ({ id: `c${i}`, type: "chart", attrs: { spec: { version: 1, type: "table" } as JsonValue, csv: "Region,Sales\nStale,1\n", source: { tableId: "t" } } });
    const blocks = [big, p(text("x".repeat(300_000))), ...Array.from({ length: 8 }, (_, i) => linked(i))];
    await expect(exportPdf(doc(...blocks))).rejects.toMatchObject({ code: "too_large" });
    // Without the linked charts the same document is within the size.
    await expect(exportPdf(doc(...blocks.slice(0, 2)))).resolves.toBeInstanceOf(Uint8Array);
  });
});
