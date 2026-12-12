import { it } from "vitest";
import { readCsv, renderChart } from "../../src/index.ts";
const start = Date.UTC(2000, 0, 1);
const t = readCsv(["Date,Value,Group", ...Array.from({ length: 100_000 }, (_, i) => `${new Date(start + i * 3_600_000).toISOString()},${(i % 89)},G${i % 5}`)].join("\n"));
it("probe", () => {
  for (const stack of ["stacked", "none"] as const) {
    const spec = { version: 1 as const, type: "area" as const, x: "Date", y: ["Value"], series: "Group", stack };
    renderChart(t, spec);
    const times: number[] = [];
    for (let i = 0; i < 3; i++) { const s = performance.now(); renderChart(t, spec); times.push(performance.now() - s); }
    console.log(stack, Math.min(...times).toFixed(1), renderChart(t, spec).svg.length);
  }
});
