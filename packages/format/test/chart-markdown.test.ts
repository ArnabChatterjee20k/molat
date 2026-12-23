import { chartBlock, MAX_INLINE_CSV_LENGTH, readCsv, SAMPLE_CSV, tableFromCells, writeCsv } from "@molat/charts";
import { createEditor } from "@molat/engine";
import type { Block, Doc, JsonValue, SchemaSpec } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { fromMarkdown, toHTML, toMarkdown, validateDoc } from "../src/index.ts";
import { block, code, doc, p, t, unwrap } from "./docs.ts";
import { countingIds, schema as baseSchema } from "./schema.ts";

// The test schema plus the chart block, at the top level and inside quotes.
const schema: SchemaSpec = {
  ...baseSchema,
  blocks: { ...baseSchema.blocks, chart: chartBlock.spec, blockquote: { kind: "container", children: [...(baseSchema.blocks.blockquote as unknown as { children: readonly string[] }).children, "chart"] } },
  topLevel: [...baseSchema.topLevel!, "chart"],
};

/** The CSV as the writer gives it, so a document built from it reads back exactly. */
const normal = (csv: string): string => writeCsv(readCsv(csv), { newline: "\n" });

const rows = Array.from({ length: 12 }, (_, i) => [`2024-${String(i + 1).padStart(2, "0")}`, ["North", "South", "East"][i % 3]!, ["Laptops", "Phones"][i % 2]!, String(1000 + i * 137), String(20 + ((i * 7) % 13)), String(300 + i * 41)]);
const salesCsv = normal(["Month,Region,Product,Sales,Units,Cost", ...rows.map((row) => row.join(","))].join("\n"));

/** One spec for each chart type. */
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

const chart = (id: string, spec: object, csv: string): Block => ({ id, type: "chart", attrs: { spec: { version: 1, ...spec } as JsonValue, csv } });
const read = (markdown: string, options?: Parameters<typeof fromMarkdown>[2]): Doc => unwrap(fromMarkdown(markdown, schema, options));

/** The faster of three timed runs after one warm-up, so a collection or a busy runner in one run doesn't fail it. */
function fastest<T>(run: () => T): { result: T; ms: number } {
  let result = run();
  let ms = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    result = run();
    ms = Math.min(ms, performance.now() - start);
  }
  return { result, ms };
}

describe("a chart block in Markdown", () => {
  test.each(Object.entries(specs))("a %s chart goes JSON → Markdown → JSON unchanged, ids included", (type, spec) => {
    const d = doc(p(t("before")), chart(`c-${type}`, { type, title: `A ${type} chart`, ...spec }, salesCsv), p(t("after")));
    expect(validateDoc(d, schema).ok).toBe(true);
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown).toContain("```chart <!-- b:c-");
    expect(read(markdown)).toEqual(d);
  });

  test.each(Object.entries(specs))("a %s chart reads back from plain Markdown with fresh ids", (type, spec) => {
    const d = doc(chart("c", { type, ...spec }, salesCsv));
    const back = read(toMarkdown(d), { createId: countingIds() });
    expect(back.blocks).toHaveLength(1);
    expect(back.blocks[0]).toMatchObject({ type: "chart", attrs: d.blocks[0]!.attrs });
  });

  test("the fence holds the spec as one line of JSON, then the data as CSV", () => {
    const spec = { version: 1, type: "column", x: "Region", y: ["Sales"], title: "Sales by region" };
    const csv = normal("Region,Sales\nNorth,10\nSouth,20");
    const markdown = toMarkdown(doc({ id: "c", type: "chart", attrs: { spec, csv } }));
    expect(markdown).toBe(`\`\`\`chart\n${JSON.stringify(spec)}\nRegion,Sales\nNorth,10\nSouth,20\n\`\`\`\n`);
  });

  test("a chart made by the insertChart command keeps its attrs through Markdown and back", () => {
    const editor = createEditor({ blocks: [chartBlock], doc: { blocks: [{ id: "a", type: "paragraph", content: [] }] }, actor: { kind: "user", id: "local" } });
    expect(editor.run("insertChart", { sample: true, after: "a" }).ok).toBe(true);
    expect(editor.run("insertChart", { csv: SAMPLE_CSV.replace(/\n/g, "\r\n"), after: "a" }).ok).toBe(true);
    for (const inserted of editor.doc.blocks.filter((b) => b.type === "chart")) {
      const d = doc(inserted);
      expect(read(toMarkdown(d)).blocks[0]!.attrs).toEqual(inserted.attrs);
    }
  });

const cell = (id: string, text: string, column: string, type = "table_cell"): Block => ({ id, type, attrs: { column }, children: [{ id: `${id}p`, type: "paragraph", content: [{ text }] }] });
/** A table block whose first row is the header. */
const tableBlock = (id: string, rows: readonly (readonly string[])[]): Block => ({
  id,
  type: "table",
  children: [
    ...rows[0]!.map((_, c): Block => ({ id: `${id}c${c}`, type: "table_column" })),
    ...rows.map((row, r): Block => ({ id: `${id}r${r}`, type: "table_row", ...(r === 0 ? { attrs: { header: true } } : {}), children: row.map((text, c) => cell(`${id}r${r}c${c}`, text, `${id}c${c}`, r === 0 ? "table_header" : "table_cell")) })),
  ],
});
const linkedSales = (): Block[] => [
  tableBlock("t", [["Region", "Sales"], ["North", "10"], ["South", "25"]]),
  { id: "c", type: "chart", attrs: { spec: { version: 1, type: "column", x: "Region", y: ["Sales"], alt: "Linked sales" } as JsonValue, csv: "Region,Sales\nStale,1\n", source: { tableId: "t" } } },
];

  test("a chart that follows a table is written with the table's data as it is now", () => {
    const d = doc(...linkedSales());
    const markdown = toMarkdown(d);
    expect(markdown).toContain("Region,Sales\\nNorth,10\\nSouth,25\\n");
    expect(markdown).not.toContain("Stale");
    const html = toHTML(d, { blocks: [chartBlock] });
    expect(html).toContain("North");
    expect(html).not.toContain("Stale");
    // A chart whose table is gone keeps its stored data.
    expect(toMarkdown(doc(linkedSales()[1]!))).toContain("Stale,1");
  });

  test("a chart that follows a URL keeps its address and its data in Markdown and JSON", () => {
    const d = doc({ ...linkedSales()[1]!, attrs: { ...linkedSales()[1]!.attrs, source: { url: "https://data.example/sales.csv?a=1&b=--%3E", refreshMinutes: 30 } } });
    expect(read(toMarkdown(d, { ids: true }))).toEqual(d);
    expect(unwrap(validateDoc(JSON.parse(JSON.stringify(d)), schema))).toEqual(d);
    expect(toHTML(d, { blocks: [chartBlock] })).toContain("Stale");
  });

  test("a header of only years stays the header in the fence", () => {
    const d = doc(chart("y", { type: "scatter", x: "2020", y: ["2021"] }, "2020,2021\n1,2\n3,5\n"));
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown).toContain("\n2020,2021\n1,2\n3,5\n");
    expect(markdown).not.toContain("Column 1");
    expect(read(markdown)).toEqual(d);
  });

  test("a chart inside a quote and next to code is read back as written", () => {
    const d = doc(block("blockquote", [chart("q", { type: "column", x: "Region", y: ["Sales"] }, salesCsv)]), code("x = 1", "chart-ish"));
    expect(read(toMarkdown(d, { ids: true }))).toEqual(d);
  });

  test("cells that look like formulas are escaped in the fence and restored on read", () => {
    const cells = [["Name", "Value"], ["=SUM(A1)", "1"], ["+cmd", "2"], ["-x", "3"], ["@a", "4"], ["\tz", "5"], ["'=quoted", "6"]];
    const csv = writeCsv(tableFromCells(cells), { newline: "\n" });
    const d = doc(chart("c", { type: "column", x: "Name", y: ["Value"] }, csv));
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown).toContain("'=SUM(A1),1");
    expect(markdown).toContain("'+cmd,2");
    const back = read(markdown);
    expect(back).toEqual(d);
    const table = readCsv(back.blocks[0]!.attrs!.csv as string);
    expect(table.columns[0]!.cells).toEqual(["=SUM(A1)", "+cmd", "-x", "@a", "\tz", "'=quoted"]);
  });

  test("a cell with backticks and quotes round-trips exactly in a longer fence", () => {
    const csv = writeCsv(tableFromCells([["Name", "Value"], ["```\nfence", "2"], ["say \"hi\", ok", "3"]]), { newline: "\n" });
    const d = doc(chart("c", { type: "column", x: "Name", y: ["Value"] }, csv));
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown.startsWith("````chart")).toBe(true);
    expect(read(markdown)).toEqual(d);
  });

  test("a cell with a carriage return round-trips exactly through the fallback syntax", () => {
    const csv = writeCsv(tableFromCells([["Name", "Value"], ["a\rb", "1"]]), { newline: "\n" });
    const d = doc(chart("c", { type: "column", x: "Name", y: ["Value"] }, csv));
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown).toContain("<!-- block:chart");
    expect(read(markdown)).toEqual(d);
  });

  test("a chart whose CSV grows past the reader's cap when written is kept in the fallback syntax", () => {
    // Each "=1" cell gets an apostrophe when written: 3 characters a row stored, 4 written.
    const rowCount = Math.floor((MAX_INLINE_CSV_LENGTH - 2) / 3);
    const csv = `a\n${"=1\n".repeat(rowCount)}`;
    expect(csv.length).toBeLessThanOrEqual(MAX_INLINE_CSV_LENGTH);
    const d = doc(chart("c", { type: "column", x: "a", y: ["a"] }, csv));
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown).toContain("<!-- block:chart");
    expect(markdown).not.toContain("```chart");
    expect(read(markdown, { maxLength: 2_000_000, maxWork: Number.POSITIVE_INFINITY })).toEqual(d);
  });

  test("a chart with CSV just under the cap is written as a fence and read back", () => {
    const row = "a-long-category-name,1\n";
    const csv = `Name,Value\n${row.repeat(Math.floor((MAX_INLINE_CSV_LENGTH - 11) / row.length))}`;
    expect(csv.length).toBeGreaterThan(MAX_INLINE_CSV_LENGTH - row.length - 11);
    const d = doc(chart("c", { type: "column", x: "Name", y: ["Value"] }, csv));
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown).toContain("```chart");
    expect(read(markdown, { maxLength: 2_000_000 })).toEqual(d);
  });

  test("a chart with a CSV of many short numeric rows near the cap is refused under the default work limit, and reads when it is lifted", () => {
    const csv = `a,b\n${"1,2\n".repeat(Math.floor((MAX_INLINE_CSV_LENGTH - 4) / 4))}`;
    expect(csv.length).toBeLessThanOrEqual(MAX_INLINE_CSV_LENGTH);
    const d = doc(chart("c", { type: "column", x: "a", y: ["b"] }, csv));
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown).toContain("```chart");
    expect(fromMarkdown(markdown, schema, { maxLength: 2_000_000 })).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(read(markdown, { maxLength: 2_000_000, maxWork: Number.POSITIVE_INFINITY })).toEqual(d);
  });

  test("a code block whose language is chart stays a code block", () => {
    const text = `${JSON.stringify({ version: 1, type: "column", x: "Region", y: ["Sales"] })}\nRegion,Sales\nNorth,10\n`;
    const d = doc(code(text, "chart"));
    expect(read(toMarkdown(d, { ids: true }))).toEqual(d);
  });

  test("a chart the fence cannot hold is kept in the fallback syntax with its exact attrs", () => {
    const d = doc({ id: "c", type: "chart", attrs: { spec: { version: 1, type: "column", x: "a", y: ["b"], futureField: { nested: [1, 2] } }, csv: "a,b\n1,2\n" } });
    // Unknown spec fields are kept, so this one does fit the fence; attrs beyond spec and csv do not.
    expect(read(toMarkdown(d, { ids: true }))).toEqual(d);
    const extra = doc({ id: "c", type: "chart", attrs: { spec: { version: 1, type: "column", x: "a", y: ["b"] }, csv: "a,b\n1,2\n", other: 1 } });
    const markdown = toMarkdown(extra, { ids: true });
    expect(markdown).toContain("<!-- block:chart");
    expect(markdown).not.toContain("```chart");
  });
});

describe("reading a chart fence from anyone", () => {
  const fence = (body: string) => `\`\`\`chart\n${body}\n\`\`\`\n`;
  const validSpec = JSON.stringify({ version: 1, type: "column", x: "a", y: ["b"] });

  test.each([
    ["JSON that is not JSON", fence("{nope\na,b\n1,2")],
    ["a spec of the wrong version", fence(`${JSON.stringify({ version: 2, type: "column" })}\na,b\n1,2`)],
    ["an unknown chart type", fence(`${JSON.stringify({ version: 1, type: "radar" })}\na,b\n1,2`)],
    ["a spec with no data after it", "```chart\n" + validSpec + "\n```\n"],
    ["data that is not a table", fence(`${validSpec}\n"unclosed,1`)],
    ["a spec that is an array", fence(`[1,2]\na,b\n1,2`)],
  ])("%s is read as a code block, not a chart and not an error", (_name, markdown) => {
    const back = read(markdown);
    expect(back.blocks.map((b) => b.type)).toEqual(["code_block"]);
    expect(back.blocks[0]!.attrs).toEqual({ language: "chart" });
  });

  test("without the chart block in the schema the fence is code", () => {
    const back = unwrap(fromMarkdown(fence(`${validSpec}\na,b\n1,2`), baseSchema));
    expect(back.blocks.map((b) => b.type)).toEqual(["code_block"]);
  });

  test("a valid fence is a chart", () => {
    const back = read(fence(`${validSpec}\na,b\n1,2`));
    expect(back.blocks[0]).toMatchObject({ type: "chart", attrs: { spec: JSON.parse(validSpec), csv: "a,b\n1,2\n" } });
  });

  const budget = timeBudgetMs();
  const maxLength = 2_000_000;
  const hostile: [string, string][] = [
    ["a spec of 200,000 opening brackets", fence(`${"[".repeat(200_000)}\na,b\n1,2`)],
    ["a spec nested 60,000 deep, inside the size cap", fence(`${"[".repeat(30_000)}${"]".repeat(30_000)}\na,b\n1,2`)],
    ["a spec of 10,000 unclosed objects", fence(`{${'"a":{'.repeat(10_000)}\na,b\n1,2`)],
    ["250,000 characters of unmatched CSV quotes", fence(`${validSpec}\n${'"'.repeat(250_000)}`)],
    ["a CSV row with 100,000 columns", fence(`${validSpec}\n${"a,".repeat(100_000)}`)],
    ["20,000 one-character CSV rows", fence(`${validSpec}\n${"a\n".repeat(20_000)}`)],
    ["5,000 chart fences that never close their JSON", "```chart\n{\n```\n".repeat(5_000)],
    ["a CSV past the inline cap", fence(`${validSpec}\na,b\n${"1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31,32\n".repeat(MAX_INLINE_CSV_LENGTH / 80)}`)],
  ];
  test.each(hostile)("%s reads within budget without throwing", (_name, markdown) => {
    const { result, ms } = fastest(() => fromMarkdown(markdown, schema, { maxLength, maxWork: Number.POSITIVE_INFINITY }));
    expect(result.ok).toBe(true);
    expect(ms).toBeLessThan(budget);
  });

  test("a chart with the largest CSV the block keeps is written and read within budget", () => {
    const body = Array.from({ length: 12_000 }, (_, i) => `r${i},${i}`).join("\n");
    const csv = normal(`Name,Value\n${body}`).slice(0, MAX_INLINE_CSV_LENGTH).replace(/[^\n]*$/, "");
    expect(csv.length).toBeGreaterThan(100_000);
    const d = doc(chart("c", { type: "column", x: "Name", y: ["Value"] }, csv));
    const written = fastest(() => toMarkdown(d, { ids: true }));
    expect(written.ms).toBeLessThan(budget);
    const readBack = fastest(() => fromMarkdown(written.result, schema, { maxLength, maxWork: Number.POSITIVE_INFINITY }));
    expect(readBack.ms).toBeLessThan(budget);
    expect(unwrap(readBack.result)).toEqual(d);
  });
});

describe("a chart with an attached data file", () => {
  const withFile = (): Doc => doc({ id: "f", type: "chart", attrs: { spec: { version: 1, type: "column", x: "Region", y: ["Sales"] } as JsonValue, csv: "", file: { url: "https://files.example/big.csv", name: "big.csv" } } });

  test("goes JSON → Markdown → JSON and JSON → HTML unchanged, keeping its address", () => {
    const d = withFile();
    expect(validateDoc(d, schema).ok).toBe(true);
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown).toContain("https://files.example/big.csv");
    expect(read(markdown)).toEqual(d);
    // The writers can't fetch: the HTML carries the address as data and draws no chart from it.
    expect(() => toHTML(d, { blocks: [chartBlock] })).not.toThrow();
  });

  test("a file address that is not http or https is refused when the document is read", () => {
    const d = doc({ id: "f", type: "chart", attrs: { spec: { version: 1, type: "column", x: "Region", y: ["Sales"] } as JsonValue, csv: "", file: { url: "javascript:alert(1)" } } });
    expect(validateDoc(d, schema).ok).toBe(false);
  });
});
