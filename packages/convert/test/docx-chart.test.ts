import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { renderChart, readCsv } from "@molat/charts";
import type { Block, Doc, JsonValue } from "@molat/engine";
import { exportDocx, importDocx, maxCharts } from "../src/index.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { doc, image, p, pngDataUrl, text, unzipText } from "./kit.ts";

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

const svgNamespace = "http://schemas.microsoft.com/office/drawing/2016/SVG/main";

/** The text of every paragraph in a document, tables included. */
function allText(blocks: readonly Block[]): string[] {
  return blocks.flatMap((block) => [...(block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")), ...allText(block.children ?? [])].filter((line) => line !== ""));
}

function typesIn(blocks: readonly Block[]): string[] {
  return blocks.flatMap((block) => [block.type, ...typesIn(block.children ?? [])]);
}

describe("DOCX export of a chart block", () => {
  it("draws stored data whose header is only years with its header as the names", async () => {
    const years = "2020,2021\n1,2\n3,5\n";
    const spec = { type: "scatter", alt: "Years chart", x: "2020", y: ["2021"] };
    const files = unzipSync(await exportDocx(doc(chart(spec, years))));
    expect(strFromU8(files["word/media/image2.svg"]!)).toBe(renderChart(readCsv(years, { header: true }), { version: 1, ...spec }).svg);
  });

  it.each(Object.entries(specs))("embeds a %s chart as an SVG picture with a PNG stand-in, and its data as a table", async (type, spec) => {
    const input = chart({ type, title: `A ${type} chart`, alt: `Alt of the ${type} chart`, ...spec });
    const file = await exportDocx(doc(p(text("Before")), input, p(text("After"))));
    const files = unzipSync(file);
    const parts = unzipText(file);
    // The SVG part is the charts package's output for this data and spec.
    const expected = renderChart(readCsv(salesCsv), { version: 1, type, title: `A ${type} chart`, alt: `Alt of the ${type} chart`, ...spec }).svg;
    expect(strFromU8(files["word/media/image2.svg"]!)).toBe(expected);
    expect(files["word/media/image1.png"]).toBeDefined();
    // Relationships: the stand-in first, then the SVG; the SVG's type is registered.
    const rels = parts["word/_rels/document.xml.rels"]!;
    expect(rels).toContain('Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"');
    expect(rels).toContain('Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image2.svg"');
    expect(parts["[Content_Types].xml"]).toContain('Extension="svg" ContentType="image/svg+xml"');
    expect(parts["[Content_Types].xml"]).toContain('Extension="png" ContentType="image/png"');
    // The picture: raster stand-in as the blip, the SVG in the svgBlip extension, the alt text as its description.
    const xml = parts["word/document.xml"]!;
    expect(xml).toContain('<a:blip r:embed="rId4"><a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}">');
    expect(xml).toContain(`<asvg:svgBlip xmlns:asvg="${svgNamespace}" r:embed="rId5"/>`);
    expect(xml).toContain(`descr="Alt of the ${type} chart"`);
    expect(xml).toContain('name="Molat chart 1"');
    // The data table follows the picture, with the title as its caption.
    expect(xml.indexOf("<w:drawing>")).toBeLessThan(xml.indexOf("<w:tbl>"));
    expect(xml).toContain("Month");
    expect(xml).toContain("Laptops");
    expect(xml).toContain(`A ${type} chart`);
  });

  it("shares one PNG stand-in between charts and gives each its own SVG", async () => {
    const file = await exportDocx(doc(chart({ type: "column", x: "Region", y: ["Sales"] }), chart({ type: "pie", x: "Region", y: ["Sales"] })));
    const names = Object.keys(unzipSync(file)).filter((name) => name.startsWith("word/media/"));
    expect(names.sort()).toEqual(["word/media/image1.png", "word/media/image2.svg", "word/media/image3.svg"]);
  });

  it("writes the same bytes every time", async () => {
    const input = doc(chart({ type: "line", title: "Trend", x: "Month", y: ["Sales"] }));
    expect(await exportDocx(input)).toEqual(await exportDocx(input));
  });

  it("writes the title of a chart it cannot draw, and of those past maxCharts", async () => {
    const bad = chart({ type: "column", title: "No such column", x: "Nope", y: ["Sales"] });
    const small = Array.from({ length: maxCharts + 2 }, () => chart({ type: "sparkline", title: "Tiny", x: "Month", y: ["Sales"] }));
    const file = await exportDocx(doc(bad, ...small));
    const xml = unzipText(file)["word/document.xml"]!;
    expect(xml).toContain("No such column");
    expect(xml.match(/<w:drawing>/g)).toHaveLength(maxCharts);
    expect(xml.match(/<w:t[^>]*>Tiny<\/w:t>/g)!.length).toBeGreaterThanOrEqual(2);
  });

  it("limits the data table to its first rows and says how many it left out", async () => {
    const long = ["Name,Value", ...Array.from({ length: 500 }, (_, i) => `n${i},${i}`)].join("\n");
    const xml = unzipText(await exportDocx(doc(chart({ type: "column", x: "Name", y: ["Value"] }, long))))["word/document.xml"]!;
    expect(xml).toContain("n199");
    expect(xml).not.toContain("n200<");
    expect(xml).toContain("and 300 more rows");
  });

  it("escapes a title that holds markup", async () => {
    const title = `A <b>&"x'</w:t><w:p/> chart`;
    const files = unzipSync(await exportDocx(doc(chart({ type: "column", title, x: "Region", y: ["Sales"] }))));
    const xml = strFromU8(files["word/document.xml"]!);
    expect(xml).not.toContain("<w:p/> chart");
    expect(xml).toContain("A &lt;b&gt;&amp;");
    // The SVG part is well formed text: the title is escaped inside it too.
    expect(strFromU8(files["word/media/image2.svg"]!)).not.toContain("</w:t>");
  });

  const budget = timeBudgetMs();
  it("exports charts of the most data a block keeps within budget", async () => {
    const columns = ["Name,Value", ...Array.from({ length: 3_000 }, (_, i) => `c${i},${i % 97}`)].join("\n");
    const input = doc(chart({ type: "column", x: "Name", y: ["Value"] }, columns));
    await exportDocx(input);
    let ms = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      await exportDocx(input);
      ms = Math.min(ms, performance.now() - start);
    }
    expect(ms).toBeLessThan(budget);
  });
});

describe("DOCX import of an exported chart", () => {
  it("gives back the chart's data as a table with the title as caption, and no picture", async () => {
    const before = doc(p(text("Before")), chart({ type: "column", title: "Sales by region", x: "Region", y: ["Sales"] }), p(text("After")));
    const back: Doc = await importDocx(await exportDocx(before));
    const types = typesIn(back.blocks);
    expect(types).not.toContain("image");
    expect(types).not.toContain("chart");
    expect(types).toContain("table");
    const lines = allText(back.blocks);
    expect(lines).toContain("Before");
    expect(lines).toContain("After");
    expect(lines).toContain("Sales by region");
    // The header row and every data row, cell by cell.
    for (const cell of ["Month", "Region", "Product", "Sales", "Units", "Cost", "2024-01", "North", "Laptops", "1000", "2024-12", "East", "1000"]) expect(lines).toContain(cell);
    const table = back.blocks.find((block) => block.type === "table")!;
    expect(table.children!.filter((child) => child.type === "table_row")).toHaveLength(13);
  });

  it("keeps an unrelated picture whose name only starts like a chart's", async () => {
    const files = unzipSync(await exportDocx(doc(image(pngDataUrl, "A logo", 10, 10))));
    const renamed = strFromU8(files["word/document.xml"]!).replaceAll('name="Picture 1"', 'name="Molat chart logo"');
    expect(renamed).toContain('name="Molat chart logo"');
    const back = await importDocx(zipSync({ ...files, "word/document.xml": strToU8(renamed) }));
    expect(typesIn(back.blocks)).toContain("image");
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

describe("DOCX export of a chart that follows a table", () => {
  it("draws a chart that follows a table from the table's data as it is now", async () => {
    const linkedSpec = { version: 1, type: "column", x: "Region", y: ["Sales"] };
    const linked: Block = { id: "c", type: "chart", attrs: { spec: linkedSpec as JsonValue, csv: "Region,Sales\nStale,1\n", source: { tableId: "t" } } };
    const files = unzipSync(await exportDocx(doc(salesTable(), linked)));
    expect(strFromU8(files["word/media/image2.svg"]!)).toBe(renderChart(readCsv("Region,Sales\nNorth,10\nSouth,25"), linkedSpec).svg);
  });
});
