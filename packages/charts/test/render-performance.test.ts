import { describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { type ChartSpec, readCsv, renderChart, type Table } from "../src/index.ts";

/** The best of three runs after a warm-up, in ms. */
function best(run: () => unknown): number {
  run();
  const times: number[] = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    run();
    times.push(performance.now() - start);
  }
  return Math.min(...times);
}

const day = 86_400_000;
const start = Date.UTC(2000, 0, 1);
const hundredK = readCsv(
  ["Date,Value,Other,Group", ...Array.from({ length: 100_000 }, (_, i) => `${new Date(start + i * 3_600_000).toISOString()},${(Math.sin(i / 300) * 50 + (i % 89)).toFixed(2)},${i % 1000},G${i % 5}`)].join("\n"),
);

describe("performance", () => {
  it("renders a 100k-row line chart in under 200 ms", () => {
    const spec: ChartSpec = { version: 1, type: "line", x: "Date", y: ["Value"] };
    const ms = best(() => renderChart(hundredK, spec));
    console.log(`100k-row line chart: best of 3 ${ms.toFixed(1)} ms`);
    // 200 ms is the target; the shared local machine gets the local time budget instead.
    expect(ms).toBeLessThan(process.env.CI ? 200 : Math.max(200, timeBudgetMs()));
  });

  it("reads 100k CSV rows within budget", () => {
    const text = ["Date,Value", ...Array.from({ length: 100_000 }, (_, i) => `${new Date(start + i * day).toISOString().slice(0, 10)},${i * 1.5}`)].join("\n");
    const ms = best(() => readCsv(text));
    console.log(`100k-row CSV read: best of 3 ${ms.toFixed(1)} ms`);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  // Worst cases for the renderer: as many distinct categories, points and series as a table can hold.
  const worst: { name: string; table: Table; spec: ChartSpec }[] = [
    { name: "a column chart of 100k distinct categories", table: hundredK, spec: { version: 1, type: "column", x: "Date", y: ["Value"], series: "Group" } },
    { name: "a bar chart of 100k distinct labels", table: hundredK, spec: { version: 1, type: "bar", x: "Date", y: ["Value"], sort: { by: "y", order: "desc" } } },
    { name: "a scatter plot of 100k points", table: hundredK, spec: { version: 1, type: "scatter", x: "Other", y: ["Value"], series: "Group" } },
    { name: "a bubble chart of 100k points", table: hundredK, spec: { version: 1, type: "bubble", x: "Other", y: ["Value"], size: "Other" } },
    { name: "a heatmap of 100k cells", table: hundredK, spec: { version: 1, type: "heatmap", x: "Date", series: "Other", y: ["Value"], labels: true } },
    { name: "a pie of 100k slices", table: hundredK, spec: { version: 1, type: "pie", x: "Date", y: ["Value"] } },
    { name: "a stacked area of 100k points", table: hundredK, spec: { version: 1, type: "area", x: "Date", y: ["Value", "Other"], stack: "percent" } },
    { name: "a histogram of 100k values in 200 bins", table: hundredK, spec: { version: 1, type: "histogram", x: "Value", bins: 200 } },
    { name: "a table view of 100k rows", table: hundredK, spec: { version: 1, type: "table", sort: { by: "y", order: "desc" }, y: ["Value", "Date"] } },
  ];
  it("renders a 100k-row stacked area split into series in under 200 ms", () => {
    const spec: ChartSpec = { version: 1, type: "area", x: "Date", y: ["Value"], series: "Group", stack: "stacked" };
    const ms = best(() => renderChart(hundredK, spec));
    console.log(`100k-row stacked area in 5 series: best of 3 ${ms.toFixed(1)} ms`);
    expect(ms).toBeLessThan(process.env.CI ? 200 : Math.max(200, timeBudgetMs()));
  });

  for (const { name, table, spec } of worst) {
    it(`renders ${name} within budget and bounded size`, () => {
      let size = 0;
      const ms = best(() => {
        size = renderChart(table, spec).svg.length;
      });
      expect(ms).toBeLessThan(timeBudgetMs());
      expect(size).toBeLessThan(2_000_000);
    });
  }
});
