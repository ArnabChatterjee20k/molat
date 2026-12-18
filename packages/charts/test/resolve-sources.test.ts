import { MAX_NESTING } from "@molat/engine";
import type { Block, Doc } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { resolveChartSources } from "../src/index.ts";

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

  it("walks a document of many charts nested as deep as documents may go within the time budget", () => {
    let inner: Block = linked("deep");
    for (let i = 0; i < MAX_NESTING - 2; i++) inner = { id: `q${i}`, type: "blockquote", children: [inner] };
    const doc: Doc = { blocks: [sales, inner, ...Array.from({ length: 3_000 }, (_, i) => linked(`c${i}`))] };
    resolveChartSources(doc);
    const { ms, value } = timeFastest(() => resolveChartSources(doc));
    expect(value).not.toBe(doc);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
