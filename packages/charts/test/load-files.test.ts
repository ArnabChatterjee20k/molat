import { describe, expect, it, vi } from "vitest";
import type { Block } from "@molat/engine";
import { chartTableOf, type ChartDataFile, fetchChartData, loadChartFiles, MAX_CHART_FILES, MAX_CHART_FILES_LENGTH, readCsv, type Table } from "../src/index.ts";

const spec = { version: 1, type: "column", x: "Region", y: ["Sales"], title: "Sales" };
const chart = (id: string, url: string): Block => ({ id, type: "chart", attrs: { spec, csv: "", file: { url } } });
const table = readCsv("Region,Sales\nNorth,10\n", { header: true });
/** A table that counts for `length` characters, without holding them. */
const tableOf = (length: number): Table => ({ columns: [{ name: "a", type: "category", values: [], cells: [{ length: length - 1 } as string] }], rowCount: 1 });
const at = (n: number) => `https://files.example/${n}.csv`;

describe("loadChartFiles", () => {
  it("loads each address once, for every chart at any depth, and leaves other blocks alone", async () => {
    const load = vi.fn(async (_file: ChartDataFile) => table);
    const quote: Block = { id: "q", type: "blockquote", children: [chart("b", at(1)), chart("c", at(2))] };
    const inline: Block = { id: "i", type: "chart", attrs: { spec, csv: "Region,Sales\nNorth,1\n" } };
    const files = await loadChartFiles([chart("a", at(1)), quote, inline, { id: "x", type: "chart", attrs: { spec, csv: "", file: { url: "ftp://files.example/a" } } }], load);
    expect([...files.keys()]).toEqual(["a", "b", "c"]);
    expect(load.mock.calls.map(([file]) => file.url)).toEqual([at(1), at(2)]);
    expect(chartTableOf(chart("a", at(1)), files)).toBe(table);
    expect(chartTableOf(inline, files).rowCount).toBe(1);
    expect(() => chartTableOf(chart("z", at(9)), files)).toThrowError(expect.objectContaining({ code: "data_unavailable" }));
  });

  it("loads nothing without a loader, and leaves out a file that fails", async () => {
    expect((await loadChartFiles([chart("a", at(1))], undefined)).size).toBe(0);
    const files = await loadChartFiles([chart("a", at(1)), chart("b", at(2))], async ({ url }) => {
      if (url === at(1)) throw new Error("gone");
      return table;
    });
    expect([...files.keys()]).toEqual(["b"]);
  });

  it("takes fetchChartData as it is", async () => {
    vi.stubGlobal("fetch", async () => new Response("Region,Sales\nNorth,7\n", { headers: { "content-type": "text/csv" } }));
    try {
      expect((await loadChartFiles([chart("a", at(1))], fetchChartData)).get("a")!.columns[1]!.values).toEqual([7]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("caps how many files it loads, and the data drawn from them, counted for each chart", async () => {
    const load = vi.fn(async (_file: ChartDataFile) => table);
    const many = Array.from({ length: MAX_CHART_FILES + 5 }, (_, i) => chart(`c${i}`, at(i)));
    // A chart past the cap whose file is loaded already is still drawn.
    expect((await loadChartFiles([...many, chart("again", at(0))], load)).size).toBe(MAX_CHART_FILES + 1);
    expect(load).toHaveBeenCalledTimes(MAX_CHART_FILES);

    const half = MAX_CHART_FILES_LENGTH / 2;
    const same = await loadChartFiles([chart("a", at(1)), chart("b", at(1)), chart("c", at(1))], async () => tableOf(half));
    expect([...same.keys()]).toEqual(["a", "b"]);
    const large = vi.fn(async (_file: ChartDataFile) => tableOf(half + 1));
    const files = await loadChartFiles(many, large);
    expect([...files.keys()]).toEqual(["c0"]);
    // Two at once: the ones after the cap was passed are never asked for.
    expect(large.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("stops waiting when the time is up, also for a loader that never answers, and keeps what it has", async () => {
    let aborted = 0;
    const files = await loadChartFiles(
      [chart("a", at(1)), chart("b", at(2)), chart("c", at(3))],
      (file, { signal }) => {
        signal.addEventListener("abort", () => (aborted += 1));
        return file.url === at(1) ? Promise.resolve(table) : new Promise(() => {});
      },
      50,
    );
    expect([...files.keys()]).toEqual(["a"]);
    expect(aborted).toBe(3);
  });
});
