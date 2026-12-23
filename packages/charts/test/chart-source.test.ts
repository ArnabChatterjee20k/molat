import { createEditor } from "@molat/engine";
import type { Block, Doc, Editor } from "@molat/engine";
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { chartBlock, isChartSource, keptChartData, MAX_DATA_FILE_URL_LENGTH, parseChartSource, parseChartSourceInput, readChartSource, readChartSourceTable, resolveChartSources, type Table } from "../src/index.ts";

const user = { kind: "user", id: "local" } as const;
const spec = { version: 1, type: "column", x: "Region", y: ["Sales"] };
const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const cell = (id: string, text: string, column: string, type = "table_cell"): Block => ({ id, type, attrs: { column }, children: [paragraph(`${id}p`, text)] });

/** A table whose first row is the header, from rows of text. */
function table(id: string, rows: readonly (readonly string[])[]): Block {
  const width = Math.max(...rows.map((row) => row.length));
  const columns = Array.from({ length: width }, (_, c) => `${id}c${c}`);
  return {
    id,
    type: "table",
    children: [
      ...columns.map((column): Block => ({ id: column, type: "table_column" })),
      ...rows.map(
        (row, r): Block => ({ id: `${id}r${r}`, type: "table_row", ...(r === 0 ? { attrs: { header: true } } : {}), children: row.map((text, c) => cell(`${id}r${r}c${c}`, text, columns[c]!, r === 0 ? "table_header" : "table_cell")) }),
      ),
    ],
  };
}

const sales = table("t", [
  ["Region", "Sales", "Costs"],
  ["North", "10", "4"],
  ["South", "25", "9"],
]);
const chart = (attrs: Record<string, unknown>): Block => ({ id: "c", type: "chart", attrs: attrs as Block["attrs"] });
const docWith = (...blocks: Block[]): Doc => ({ blocks });
const editorWith = (...blocks: Block[]): Editor => createEditor({ blocks: [chartBlock], doc: docWith(...blocks), actor: user });
const okTable = (state: ReturnType<typeof readChartSource>): Table => {
  if (state.status !== "ok") throw new Error(`expected ok, got ${state.status}: ${state.message}`);
  return state.table;
};
const rowsOf = (t: Table): string[][] => Array.from({ length: t.rowCount }, (_, r) => t.columns.map((column) => column.cells[r]!));

describe("reading a chart's source", () => {
  it("takes the first row as the column names and the rest as data, typed like a CSV", () => {
    const state = readChartSource(docWith(sales), { tableId: "t" });
    const result = okTable(state);
    expect(result.columns.map((column) => `${column.name}:${column.type}`)).toEqual(["Region:category", "Sales:number", "Costs:number"]);
    expect(rowsOf(result)).toEqual([
      ["North", "10", "4"],
      ["South", "25", "9"],
    ]);
  });

  it("keeps only the chosen columns, in the order given, by header name", () => {
    const result = okTable(readChartSource(docWith(sales), { tableId: "t", columns: ["Costs", "Region"] }));
    expect(result.columns.map((column) => column.name)).toEqual(["Costs", "Region"]);
    expect(rowsOf(result)[0]).toEqual(["4", "North"]);
  });

  it("is missing when the block is gone or is not a table", () => {
    expect(readChartSource(docWith(paragraph("p")), { tableId: "t" }).status).toBe("missing");
    expect(readChartSource(docWith(paragraph("t")), { tableId: "t" }).status).toBe("missing");
  });

  it("is invalid, with a reason, when a chosen column is not in the header", () => {
    const state = readChartSource(docWith(sales), { tableId: "t", columns: ["Region", "Profit"] });
    expect(state).toMatchObject({ status: "invalid" });
    expect((state as { message: string }).message).toContain("Profit");
  });

  it("is invalid for a malformed table (a gap where a row has no cell for a column)", () => {
    const gap: Block = { ...sales, children: sales.children!.map((child) => (child.id === "tr2" ? { ...child, children: child.children!.slice(0, 2) } : child)) };
    expect(readChartSource(docWith(gap), { tableId: "t" }).status).toBe("invalid");
  });

  it("reads a table with only a header row as a table with no rows", () => {
    const headerOnly = table("t", [["Region", "Sales"]]);
    const result = okTable(readChartSource(docWith(headerOnly), { tableId: "t" }));
    expect(result.rowCount).toBe(0);
  });

  it("reads a table cell that holds several blocks as its text joined by a space", () => {
    const two = table("t", [["Region", "Sales"], ["North", "10"]]);
    const row = two.children!.find((child) => child.id === "tr1")!;
    const first = row.children![0]!;
    const edited: Block = { ...two, children: two.children!.map((child) => (child === row ? { ...row, children: [{ ...first, children: [...first.children!, paragraph("extra", "East")] }, ...row.children!.slice(1)] } : child)) };
    expect(rowsOf(okTable(readChartSource(docWith(edited), { tableId: "t" })))[0]).toEqual(["North East", "10"]);
  });
});

describe("the source attr", () => {
  it("accepts a table id with or without columns", () => {
    expect(parseChartSource({ tableId: "t" })).toEqual({ tableId: "t" });
    expect(parseChartSource({ tableId: "t", columns: ["A", "B"] })).toEqual({ tableId: "t", columns: ["A", "B"] });
  });

  it("refuses anything else", () => {
    const hostile: unknown[] = [
      null,
      "t",
      [],
      {},
      { tableId: "" },
      { tableId: 1 },
      { tableId: "x".repeat(201) },
      { tableId: "t", columns: [] },
      { tableId: "t", columns: "A" },
      { tableId: "t", columns: [1] },
      { tableId: "t", columns: [""] },
      { tableId: "t", columns: ["x".repeat(201)] },
      { tableId: "t", columns: Array.from({ length: 65 }, (_, i) => `c${i}`) },
      { tableId: "t", extra: true },
      { tableId: "t", __proto__: { columns: ["A"] }, constructor: 1 },
    ];
    for (const value of hostile) expect(isChartSource(value as never), JSON.stringify(value)?.slice(0, 60)).toBe(false);
  });

  it("refuses a column listed twice", () => {
    expect(() => parseChartSourceInput({ tableId: "t", columns: ["Region", "Sales", "Region"] })).toThrow(/only once/);
    expect(parseChartSourceInput({ tableId: "t", columns: ["Region", "region"] })).toEqual({ tableId: "t", columns: ["Region", "region"] });
    const editor = editorWith(paragraph("p", "x"), sales);
    expect(editor.run("insertChart", { after: "t", source: { tableId: "t", columns: ["Region", "Region"] }, spec })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
  });

  it("opens a document that already holds a source with a column twice, and keeps drawing from it", () => {
    const stored = { tableId: "t", columns: ["Region", "Sales", "Region"] };
    expect(isChartSource(stored)).toBe(true);
    expect(parseChartSource(stored)).toEqual(stored);
    const editor = editorWith(sales, chart({ spec, csv: "Region,Sales\nNorth,10\n", source: stored }));
    expect(readChartSource(editor.doc, stored).status).toBe("ok");
    expect(editor.run("updateChart", { blockId: "c", spec: { ...spec, title: "T" } }).ok).toBe(true);
  });

  it("is checked when a document carries it", () => {
    const attrs = { spec, csv: "Region,Sales\nNorth,10\n" };
    expect(() => editorWith(sales, chart({ ...attrs, source: { tableId: "t" } }))).not.toThrow();
    let code: string | undefined;
    try {
      editorWith(sales, chart({ ...attrs, source: { tableId: 7 } }));
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect(code).toBe("schema_violation");
  });
});

describe("the chart commands with a source", () => {
  it("insertChart stores the table's data and the source, and fails for a missing table or a spec that does not fit", () => {
    const editor = editorWith(paragraph("p", "x"), sales);
    expect(editor.run("insertChart", { after: "t", source: { tableId: "t", columns: ["Region", "Sales"] }, spec }).ok).toBe(true);
    const inserted = editor.doc.blocks.find((block) => block.type === "chart")!;
    expect(inserted.attrs).toEqual({ spec, csv: "Region,Sales\nNorth,10\nSouth,25\n", source: { tableId: "t", columns: ["Region", "Sales"] } });
    expect(editor.run("insertChart", { after: "t", source: { tableId: "nope" }, spec })).toMatchObject({ ok: false, error: { code: "block_not_found" } });
    expect(editor.run("insertChart", { after: "t", source: { tableId: "t", columns: ["Region"] }, spec })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(editor.run("insertChart", { after: "t", source: { tableId: "t" }, csv: "a,b\n1,2", spec })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
  });

  it("updateChart links, unlinks, and keeps a link when only the spec changes", () => {
    const editor = editorWith(sales, chart({ spec, csv: "Region,Sales\nNorth,1\n" }));
    expect(editor.run("updateChart", { blockId: "c", source: { tableId: "t" } }).ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs).toMatchObject({ csv: "Region,Sales,Costs\nNorth,10,4\nSouth,25,9\n", source: { tableId: "t" } });
    // Only the spec changes: the link stays and the data is the table's now.
    editor.apply({ ops: [{ type: "insert_inline", blockId: "tr2c1p", offset: 0, inlines: [{ text: "1" }] }], actor: user });
    expect(editor.run("updateChart", { blockId: "c", spec: { ...spec, title: "T" } }).ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs).toMatchObject({ csv: expect.stringContaining("South,125,9"), source: { tableId: "t" }, spec: { title: "T" } });
    // csv unlinks; source: null unlinks and keeps the data.
    expect(editor.run("updateChart", { blockId: "c", source: null }).ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs).not.toHaveProperty("source");
    expect(editor.doc.blocks[1]!.attrs!.csv).toContain("South,125,9");
    expect(editor.run("updateChart", { blockId: "c", source: { tableId: "t" } }).ok).toBe(true);
    expect(editor.run("updateChart", { blockId: "c", csv: "Region,Sales\nA,1" }).ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs).not.toHaveProperty("source");
  });

  it("a chart whose table is gone keeps its data and link when its spec changes", () => {
    const editor = editorWith(sales, chart({ spec, csv: "Region,Sales\nNorth,10\n", source: { tableId: "t" } }));
    editor.apply({ ops: [{ type: "remove_block", blockId: "t" }], actor: user });
    expect(editor.run("updateChart", { blockId: "c", spec: { ...spec, title: "Kept" } }).ok).toBe(true);
    expect(editor.doc.blocks.find((block) => block.type === "chart")!.attrs).toEqual({ spec: { ...spec, title: "Kept" }, csv: "Region,Sales\nNorth,10\n", source: { tableId: "t" } });
  });
});

describe("a table whose header is only years", () => {
  const years = table("y", [["2020", "2021"], ["1", "2"], ["3", "5"]]);
  const yearsSpec = { version: 1, type: "scatter", x: "2020", y: ["2021"] };

  it("is stored with its header names, kept when the chart is unlinked, and written to HTML with them", () => {
    const editor = editorWith(paragraph("p", "x"), years);
    expect(editor.run("insertChart", { after: "y", source: { tableId: "y" }, spec: yearsSpec }).ok).toBe(true);
    const inserted = editor.doc.blocks.find((block) => block.type === "chart")!;
    expect(inserted.attrs).toMatchObject({ csv: "2020,2021\n1,2\n3,5\n", source: { tableId: "y" } });
    expect(editor.run("updateChart", { blockId: inserted.id, source: null }).ok).toBe(true);
    const unlinked = editor.doc.blocks.find((block) => block.id === inserted.id)!;
    expect(unlinked.attrs).toEqual({ spec: yearsSpec, csv: "2020,2021\n1,2\n3,5\n" });
    expect(chartBlock.toHTML!(unlinked)).toContain("2021");
    expect(chartBlock.toHTML!(unlinked)).not.toContain("Column 1");
  });
});

describe("a chart follows its table through edits and undo", () => {
  it("reads the table as it is after an edit, after undo and after redo", () => {
    const editor = editorWith(sales, chart({ spec, csv: "x\n", source: { tableId: "t" } }));
    const sourceOf = () => okTable(readChartSource(editor.doc, { tableId: "t" }));
    expect(rowsOf(sourceOf())[1]![1]).toBe("25");
    editor.apply({ ops: [{ type: "insert_inline", blockId: "tr2c1p", offset: 0, inlines: [{ text: "1" }] }], actor: user });
    expect(rowsOf(sourceOf())[1]![1]).toBe("125");
    expect(editor.run("undo").ok).toBe(true);
    expect(rowsOf(sourceOf())[1]![1]).toBe("25");
    expect(editor.run("redo").ok).toBe(true);
    expect(rowsOf(sourceOf())[1]![1]).toBe("125");
  });

  it("a deleted table reads as missing, and undo brings it back", () => {
    const editor = editorWith(sales, chart({ spec, csv: "x\n", source: { tableId: "t" } }));
    editor.apply({ ops: [{ type: "remove_block", blockId: "t" }], actor: user });
    expect(readChartSource(editor.doc, { tableId: "t" }).status).toBe("missing");
    expect(editor.run("undo").ok).toBe(true);
    expect(readChartSource(editor.doc, { tableId: "t" }).status).toBe("ok");
  });
});

describe("hostile tables", () => {
  const big = (rows: number, columns: number, text: string): Block => table("t", Array.from({ length: rows }, () => Array.from({ length: columns }, () => text)));

  it("a table past the text cap is invalid, and reading it stays within the time budget", () => {
    const hostile = big(100, 100, "x".repeat(30));
    const read = () => readChartSourceTable(hostile);
    read();
    const { ms, value } = timeFastest(read);
    expect(value.status).toBe("invalid");
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("a cell past the cell cap is invalid", () => {
    const state = readChartSourceTable(table("t", [["A"], ["x".repeat(40_000)]]));
    expect(state).toMatchObject({ status: "invalid" });
  });

  it("deeply nested blocks in a cell are read without recursion", () => {
    let nested: Block = paragraph("leaf", "deep");
    for (let i = 0; i < 20_000; i++) nested = { id: `q${i}`, type: "blockquote", children: [nested] };
    const base = table("t", [["A"], ["x"]]);
    const row = base.children!.find((child) => child.id === "tr1")!;
    const hostile: Block = { ...base, children: base.children!.map((child) => (child === row ? { ...row, children: [{ ...row.children![0]!, children: [nested] }] } : child)) };
    const run = () => readChartSourceTable(hostile);
    run();
    const { ms, value } = timeFastest(run);
    expect(value.status).toBe("ok");
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("many columns in the header are refused by the chart's own limits", () => {
    const wide = table("t", [Array.from({ length: 5000 }, (_, i) => `c${i}`), Array.from({ length: 5000 }, () => "1")]);
    const run = () => readChartSourceTable(wide);
    run();
    const { ms, value } = timeFastest(run);
    expect(["ok", "invalid"]).toContain(value.status);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("a source that is a URL", () => {
  const url = "https://data.example/sales.csv?key=a b";
  const csv = "Region,Sales\nNorth,10\n";
  const urlChart = (source: object = { url, refreshMinutes: 30 }) => chart({ spec, csv, source });

  it("is an http or https address without credentials, and an optional refresh time", () => {
    expect(parseChartSourceInput({ url })).toEqual({ url });
    expect(parseChartSourceInput({ url: "http://data.example/", refreshMinutes: 5 })).toEqual({ url: "http://data.example/", refreshMinutes: 5 });
    const refused: unknown[] = [
      { url: "" },
      { url: 7 },
      { url: "sales.csv" },
      { url: "ftp://data.example/a.csv" },
      { url: "javascript:alert(1)" },
      { url: "https://user:pass@data.example/a.csv" },
      { url: `https://data.example/${"a".repeat(MAX_DATA_FILE_URL_LENGTH)}` },
      { url, tableId: "t" },
      { url, columns: ["Region"] },
      { url, refreshMinutes: 4 },
      { url, refreshMinutes: 10_081 },
      { url, refreshMinutes: 7.5 },
      { url, refreshMinutes: "60" },
      { url, refreshMinutes: Number.NaN },
    ];
    for (const source of refused) expect(isChartSource(source as never), JSON.stringify(source).slice(0, 80)).toBe(false);
  });

  it("stays when only the spec changes, and goes when the data is replaced", () => {
    const editor = editorWith(paragraph("p", "x"), urlChart());
    expect(editor.run("updateChart", { blockId: "c", spec: { ...spec, type: "bar" } }).ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs).toEqual({ spec: { ...spec, type: "bar" }, csv, source: { url, refreshMinutes: 30 } });
    expect(editor.run("updateChart", { blockId: "c", csv: "Region,Sales\nEast,3\n" }).ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs).not.toHaveProperty("source");
    editor.run("undo");
    expect(editor.run("updateChart", { blockId: "c", source: null }).ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs).toEqual({ spec: { ...spec, type: "bar" }, csv });
  });

  it("is not made by a command, which cannot fetch", () => {
    const editor = editorWith(paragraph("p", "x"), urlChart());
    for (const [command, args] of [["insertChart", { after: "p" }], ["updateChart", { blockId: "c" }]] as const) {
      expect(editor.run(command, { ...args, source: { url }, spec })).toMatchObject({ ok: false, error: { code: "invalid_arguments", message: expect.stringContaining("made by the server") } });
    }
  });

  it("is written with the data the block stores, also when a table goes", () => {
    const before = docWith(sales, urlChart());
    expect(resolveChartSources(before)).toEqual(before);
    expect(keptChartData(before, docWith(urlChart()))).toEqual({ ops: [], notRefreshed: 0 });
  });
});
