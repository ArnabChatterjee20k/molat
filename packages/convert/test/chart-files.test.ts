// Charts whose data is an uploaded file, in every format that draws charts.
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { DATA_FILE_LIMITS, fetchChartData, type LoadChartFile } from "@molat/charts";
import type { Block, Doc } from "@molat/engine";
import { exportPdf, exportSlidesPdf } from "@molat/pdf";
import { readPdf } from "../../pdf/test/read-pdf.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { exportDocx, exportEpub, exportPptx } from "../src/index.ts";

const csv = `Region,Sales\n${Array.from({ length: 30_000 }, (_, i) => `Region ${i % 5},${i}`).join("\n")}\n`;
const chart = (id: string, name: string, type = "column"): Block => ({ id, type: "chart", attrs: { spec: { version: 1, type, x: "Region", y: ["Sales"], title: `Title ${id}`, alt: `Alt ${id}` }, csv: "", file: { url: `https://files.example/${name}` } } });
const doc: Doc = { blocks: [chart("a", "sales.csv"), chart("b", "gone.csv")] };

/** `fetchChartData` over a host with these files. */
const loadFrom =
  (files: Record<string, string>): LoadChartFile =>
  (file, { signal }) =>
    fetchChartData(file, {
      signal,
      fetch: async (address) => {
        const text = files[String(address).split("/").pop()!];
        return text === undefined ? new Response("", { status: 404 }) : new Response(text, { headers: { "content-type": "text/csv" } });
      },
    });

/** The alternative texts of the charts drawn, and all text, of a zipped format. */
function readParts(bytes: Uint8Array, pattern: RegExp): { alts: string[]; text: string } {
  const files = unzipSync(bytes);
  const xml = Object.keys(files).filter((name) => pattern.test(name)).map((name) => strFromU8(files[name]!)).join("");
  return { alts: [...new Set([...xml.matchAll(/(?:descr|alt)="([^"]*)"/g)].map((match) => match[1]!))], text: xml };
}

const formats: Record<string, (input: Doc, loadChartFile?: LoadChartFile) => Promise<{ alts: string[]; text: string }>> = {
  PDF: async (input, loadChartFile) => {
    const read = await readPdf(await exportPdf(input, { loadChartFile }));
    return { alts: read.figureAlts, text: read.text };
  },
  "slides PDF": async (input, loadChartFile) => {
    const read = await readPdf(await exportSlidesPdf(input, { loadChartFile }));
    return { alts: read.figureAlts, text: read.text };
  },
  Word: async (input, loadChartFile) => readParts(await exportDocx(input, { loadChartFile }), /^word\/document\.xml$/),
  EPUB: async (input, loadChartFile) => readParts(await exportEpub(input, { loadChartFile }), /\.xhtml$/),
  PowerPoint: async (input, loadChartFile) => readParts(await exportPptx(input, { loadChartFile }), /^ppt\/slides\/slide\d+\.xml$/),
};

describe.each(Object.entries(formats))("%s export of charts with a data file", (_name, write) => {
  it("draws a chart whose file loads, and writes the title of one whose file doesn't", async () => {
    const { alts, text } = await write(doc, loadFrom({ "sales.csv": csv }));
    expect(alts).toEqual(["Alt a"]);
    expect(text).toContain("Title b");
  });

  it("writes the titles without a loader", async () => {
    const { alts, text } = await write(doc);
    expect(alts).toEqual([]);
    expect(text).toContain("Title a");
    expect(text).toContain("Title b");
  });

  it("writes the largest files it takes within the time budget", async () => {
    const wide = `${Array.from({ length: 10 }, (_, i) => (i === 0 ? "Region" : i === 1 ? "Sales" : `c${i}`)).join()}\n${"1,2,3,4,5,6,7,8,9,0\n".repeat(99_000)}`;
    const tall = `Region,Sales\n${Array.from({ length: 99_000 }, (_, i) => `R${i},${i}`).join("\n")}\n`;
    const quotes = `Region,Sales\n${'"'.repeat(DATA_FILE_LIMITS.maxBytes - 20)}`;
    const blocks = ["column", "line", "scatter", "pie", "heatmap"].flatMap((type, i) => [chart(`w${i}`, "wide.csv", type), chart(`t${i}`, "tall.csv", type), chart(`q${i}`, "quotes.csv", type)]);
    const load = loadFrom({ "wide.csv": wide, "tall.csv": tall, "quotes.csv": quotes });
    // Reading the files is `fetchChartData`'s cost, with its own test: here each is read once.
    const read = new Map<string, ReturnType<LoadChartFile>>();
    const loadOnce: LoadChartFile = (file, options) => read.get(file.url) ?? read.set(file.url, load(file, options)).get(file.url)!;
    const { ms } = await timeFastestAsync(() => write({ blocks }, loadOnce));
    expect(ms).toBeLessThan(timeBudgetMs());
  }, 60_000);
});
