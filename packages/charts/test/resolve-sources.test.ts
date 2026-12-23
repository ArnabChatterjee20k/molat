import { MAX_NESTING } from "@molat/engine";
import type { Block, Doc } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { keptChartData, MAX_RESOLVED_CSV_LENGTH, resolveChartSources } from "../src/index.ts";

const spec = { version: 1, type: "column", x: "Region", y: ["Sales"] };
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const cell = (id: string, text: string, column: string, type = "table_cell"): Block => ({ id, type, attrs: { column }, children: [paragraph(`${id}p`, text)] });
const table = (id: string, rows: readonly (readonly string[])[]): Block => ({
  id,
  type: "table",
  children: [
    ...rows[0]!.map((_, c): Block => ({ id: `${id}c${c}`, type: "table_column" })),
    ...rows.map((row, r): Block => ({ id: `${id}r${r}`, type: "table_row", ...(r === 0 ? { attrs: { header: true } } : {}), children: row.map((text, c) => cell(`${id}r${r}c${c}`, text, `${id}c${c}`, r === 0 ? "table_header" : "table_cell")) })),
  ],
});
const sales = table("t", [["Region", "Sales"], ["North", "10"], ["South", "25"]]);
const linked = (id: string, attrs: Record<string, unknown> = {}): Block => ({ id, type: "chart", attrs: { spec, csv: "Region,Sales\nStale,1\n", source: { tableId: "t" }, ...attrs } as Block["attrs"] });
const csvOf = (block: Block): unknown => block.attrs?.csv;

describe("resolveChartSources", () => {
  it("gives a linked chart its table's current data, also inside a container", () => {
    const doc: Doc = { blocks: [sales, linked("a"), { id: "q", type: "blockquote", children: [linked("b")] }] };
    const resolved = resolveChartSources(doc);
    expect(csvOf(resolved.blocks[1]!)).toBe("Region,Sales\nNorth,10\nSouth,25\n");
    expect(csvOf(resolved.blocks[2]!.children![0]!)).toBe("Region,Sales\nNorth,10\nSouth,25\n");
    // The input is not changed, and untouched blocks are shared.
    expect(csvOf(doc.blocks[1]!)).toBe("Region,Sales\nStale,1\n");
    expect(resolved.blocks[0]).toBe(sales);
  });

  it("keeps the stored data when the table is gone, cannot be drawn from, or the chart is not linked", () => {
    const noTable: Doc = { blocks: [linked("a")] };
    expect(resolveChartSources(noTable)).toBe(noTable);
    const missingColumn: Doc = { blocks: [sales, linked("a", { source: { tableId: "t", columns: ["Profit"] } })] };
    expect(resolveChartSources(missingColumn)).toBe(missingColumn);
    const plain: Doc = { blocks: [sales, { id: "c", type: "chart", attrs: { spec, csv: "Region,Sales\nStale,1\n" } }, linked("b", { source: { nope: 1 } })] };
    expect(resolveChartSources(plain)).toBe(plain);
  });

  it("returns the same document when the stored data is already the table's", () => {
    const doc: Doc = { blocks: [sales, linked("a", { csv: "Region,Sales\nNorth,10\nSouth,25\n" })] };
    expect(resolveChartSources(doc)).toBe(doc);
  });

  it("reads the tables of the whole document when given only a part of it", () => {
    const slide: Doc = { blocks: [linked("a")] };
    expect(csvOf(resolveChartSources(slide, { tablesFrom: { blocks: [sales, ...slide.blocks] } }).blocks[0]!)).toBe("Region,Sales\nNorth,10\nSouth,25\n");
    expect(resolveChartSources(slide, { tablesFrom: { blocks: [] } })).toBe(slide);
  });

  it("walks a document of many charts nested as deep as documents may go within the time budget", () => {
    let inner: Block = linked("deep");
    for (let i = 0; i < MAX_NESTING - 2; i++) inner = { id: `q${i}`, type: "blockquote", children: [inner] };
    const doc: Doc = { blocks: [sales, inner, ...Array.from({ length: 3_000 }, (_, i) => linked(`c${i}`))] };
    resolveChartSources(doc);
    const { ms, value } = timeFastest(() => resolveChartSources(doc));
    expect(value).not.toBe(doc);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("stops at the character budget: charts past it keep their stored data, and nothing throws", () => {
    const doc: Doc = { blocks: [sales, linked("a"), linked("b"), linked("c")] };
    // One resolved chart is 32 characters.
    const resolved = resolveChartSources(doc, { maxCharacters: 70 });
    expect(resolved.blocks.slice(1).map(csvOf)).toEqual(["Region,Sales\nNorth,10\nSouth,25\n", "Region,Sales\nNorth,10\nSouth,25\n", "Region,Sales\nStale,1\n"]);
    expect(resolveChartSources(doc, { maxCharacters: 0 })).toBe(doc);
  });

  it("reads one table and writes one CSV for thousands of linked charts, within the time budget", () => {
    // One table near the most a table block holds (8 columns of 30-character cells), and charts that each choose other columns.
    const names = Array.from({ length: 8 }, (_, c) => `c${c}`);
    const rows = [names, ...Array.from({ length: 1_000 }, (_, r) => names.map((_, c) => `${r}`.padStart(4, "0") + "x".repeat(26) + (c % 10)))];
    const big = table("t", rows.map((row) => row.map((text) => text.slice(0, 30))));
    const lists: string[][] = [];
    for (const a of names) for (const b of names) for (const c of names) for (const d of names) if (new Set([a, b, c, d]).size === 4 && lists.length < 3_000) lists.push([a, b, c, d]);
    const charts = lists.map((columns, i) => linked(`k${i}`, { source: { tableId: "t", columns } }));
    const doc: Doc = { blocks: [big, ...charts] };
    resolveChartSources(doc); // warm-up
    const { ms, value } = timeFastest(() => resolveChartSources(doc));
    expect(ms).toBeLessThan(timeBudgetMs());
    const resolved = value.blocks.slice(1).filter((block, i) => block !== charts[i]);
    const written = resolved.reduce((sum, block) => sum + (csvOf(block) as string).length, 0);
    expect(resolved.length).toBeGreaterThan(0);
    expect(resolved.length).toBeLessThan(charts.length);
    expect(written).toBeLessThanOrEqual(MAX_RESOLVED_CSV_LENGTH);
  });
});

describe("keptChartData", () => {
  it("gives the charts of a removed table its last data, and leaves charts of a table that is still there", () => {
    const other = table("u", [["Region", "Sales"], ["East", "7"]]);
    const kept = linked("b", { source: { tableId: "u" } });
    const before: Doc = { blocks: [sales, other, linked("a"), kept] };
    expect(keptChartData(before, { blocks: [other, linked("a"), kept] })).toEqual({ notRefreshed: 0, ops: [{ type: "set_block", blockId: "a", attrs: { ...linked("a").attrs, csv: "Region,Sales\nNorth,10\nSouth,25\n" } }] });
    expect(keptChartData(before, before)).toEqual({ ops: [], notRefreshed: 0 });
  });

  it("gives nothing for a chart whose data is already the table's, or whose columns the table lacks", () => {
    const same = linked("a", { csv: "Region,Sales\nNorth,10\nSouth,25\n" });
    const unknown = linked("b", { source: { tableId: "t", columns: ["Profit"] } });
    expect(keptChartData({ blocks: [sales, same, unknown] }, { blocks: [same, unknown] })).toEqual({ ops: [], notRefreshed: 1 });
  });

  it("updates at most maxCharts charts and counts the others, without counting those already up to date", () => {
    const charts = [linked("a"), linked("b"), linked("c"), linked("d", { csv: "Region,Sales\nNorth,10\nSouth,25\n" }), linked("e", { source: { tableId: "never" } })];
    const capped = keptChartData({ blocks: [sales, ...charts] }, { blocks: charts }, { maxCharts: 2 });
    // The first two in document order.
    expect(capped.ops.map((op) => op.blockId)).toEqual(["a", "b"]);
    expect(capped.notRefreshed).toBe(1);
    expect(keptChartData({ blocks: [sales, ...charts] }, { blocks: charts }).ops).toHaveLength(3);
  });

  it("goes through charts inside other blocks in document order too", () => {
    const now: Doc = { blocks: [linked("a"), { id: "q", type: "blockquote", children: [linked("b"), linked("c")] }, linked("d")] };
    const { ops } = keptChartData({ blocks: [sales, ...now.blocks] }, now, { maxCharts: 3 });
    expect(ops.map((op) => op.blockId)).toEqual(["a", "b", "c"]);
  });

  it("looks up long column lists of a wide table within the time budget", () => {
    const names = Array.from({ length: 2_000 }, (_, c) => `c${c}`);
    const wide = table("w", [names, names.map(() => "1")]);
    const last = names.slice(-63);
    const charts = Array.from({ length: 5_000 }, (_, i) => linked(`k${i}`, { source: { tableId: "w", columns: [...last, `missing${i}`] } }));
    const run = () => keptChartData({ blocks: [wide, ...charts] }, { blocks: charts });
    run();
    const { ms, value } = timeFastest(run);
    expect(value).toEqual({ ops: [], notRefreshed: 5_000 });
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
