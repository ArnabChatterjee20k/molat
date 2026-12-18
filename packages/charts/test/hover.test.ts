import { describe, expect, it } from "vitest";
import { MAX_HOVER_ITEMS } from "../src/render/frame.ts";
import { readCsv, renderChart, type ChartSpec } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { gallery, v } from "./fixtures.ts";

const hoverOf = (name: string) => {
  const item = gallery.find((each) => each.name === name)!;
  return renderChart(readCsv(item.csv), item.spec, { id: `hover-${name}` });
};

describe("the hover model every chart returns", () => {
  it("has a column per x on a line chart, with a line per series and the plot area", () => {
    const { hover, width, height } = hoverOf("line");
    expect(hover.marks).toEqual([]);
    expect(hover.columns).toHaveLength(24);
    expect(hover.plot).not.toBeNull();
    const plot = hover.plot!;
    expect(plot.x).toBeGreaterThanOrEqual(0);
    expect(plot.x + plot.width).toBeLessThanOrEqual(width);
    expect(plot.y + plot.height).toBeLessThanOrEqual(height);
    const xs = hover.columns.map((column) => column.x);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    for (const column of hover.columns) {
      expect(column.x).toBeGreaterThanOrEqual(plot.x - 0.01);
      expect(column.x).toBeLessThanOrEqual(plot.x + plot.width + 0.01);
      expect(column.lines.map((line) => line.text.split(":")[0])).toEqual(["Revenue", "Costs"]);
      for (const line of column.lines) {
        expect(line.y).toBeGreaterThanOrEqual(plot.y - 0.01);
        expect(line.y).toBeLessThanOrEqual(plot.y + plot.height + 0.01);
        expect(line.color).toMatch(/^#/);
      }
    }
    expect(hover.columns[0]!.heading).toMatch(/2023/);
  });

  it("has a column per x on area charts, stacked or not", () => {
    expect(hoverOf("area").hover.columns).toHaveLength(24);
    expect(hoverOf("area-stacked").hover.columns[0]!.lines).toHaveLength(2);
  });

  it("has a mark per bar, in category order and inside the chart", () => {
    const { hover, width, height } = hoverOf("column");
    expect(hover.columns).toEqual([]);
    expect(hover.marks.map((mark) => mark.heading)).toEqual(["North", "South", "East", "West", "Central"]);
    for (const mark of hover.marks) {
      expect(mark.lines).toHaveLength(1);
      expect(mark.width).toBeGreaterThan(0);
      expect(mark.x).toBeGreaterThanOrEqual(0);
      expect(mark.x + mark.width).toBeLessThanOrEqual(width);
      expect(mark.y + mark.height).toBeLessThanOrEqual(height);
    }
  });

  it("names the series in grouped and stacked bars, category by category", () => {
    for (const name of ["column-grouped", "column-stacked", "column-percent", "bar-stacked"]) {
      const { hover } = hoverOf(name);
      expect(hover.marks.length, name).toBe(15);
      expect(hover.marks.slice(0, 3).map((mark) => mark.heading), name).toEqual(["North", "North", "North"]);
      expect(hover.marks.slice(0, 3).map((mark) => mark.lines[0]!.text.split(":")[0]), name).toEqual(["Laptops", "Phones", "Tablets"]);
    }
    expect(hoverOf("column-percent").hover.marks[0]!.lines[0]!.text).toMatch(/%\)$/);
  });

  it("has a mark per histogram bin with its count, per heatmap cell, per dot and per slice", () => {
    expect(hoverOf("histogram").hover.marks.every((mark) => /^Count: \d+$/.test(mark.lines[0]!.text))).toBe(true);
    expect(hoverOf("heatmap").hover.marks).toHaveLength(35);
    expect(hoverOf("scatter").hover.marks).toHaveLength(40);
    expect(hoverOf("bubble").hover.marks[0]!.lines).toHaveLength(3);
    expect(hoverOf("combo").hover.marks.length).toBeGreaterThan(0);
    const pie = hoverOf("pie").hover.marks;
    expect(pie).toHaveLength(5);
    expect(pie.every((mark) => mark.sector !== undefined && mark.sector.to > mark.sector.from)).toBe(true);
    expect(pie[0]!.lines[0]!.text).toMatch(/\(\d+(\.\d)?%\)$/);
    expect(hoverOf("donut").hover.marks[0]!.sector!.inner).toBeGreaterThan(0);
  });

  it("has nothing for charts without marks", () => {
    for (const name of ["kpi", "table", "sparkline"]) {
      const { hover } = hoverOf(name);
      expect(hover.marks, name).toEqual([]);
      expect(hover.columns, name).toEqual([]);
    }
  });

  it("keeps text from the data as written, for the element to set as text", () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const csv = `Name,Value\n"${hostile.replace(/"/g, '""')}",3\nb,4`;
    const { hover } = renderChart(readCsv(csv), { version: v, type: "column", x: "Name", y: ["Value"] });
    expect(hover.marks[0]!.heading).toBe(hostile);
  });

  it("stays bounded for very many rows", () => {
    const rows = Array.from({ length: 5_000 }, (_, i) => `${i},${i % 97},${(i * 7) % 101}`);
    const csv = ["n,a,b", ...rows].join("\n");
    const specs: ChartSpec[] = [
      { version: v, type: "line", x: "n", y: ["a", "b"] },
      { version: v, type: "area", x: "n", y: ["a"] },
      { version: v, type: "scatter", x: "a", y: ["b"] },
    ];
    const table = readCsv(csv);
    const run = () => specs.map((spec) => renderChart(table, spec).hover);
    run(); // warm-up
    const { ms, value: hovers } = timeFastest(run);
    expect(ms).toBeLessThan(timeBudgetMs());
    for (const hover of hovers) {
      expect(hover.columns.length).toBeLessThanOrEqual(MAX_HOVER_ITEMS);
      expect(hover.marks.length).toBeLessThanOrEqual(MAX_HOVER_ITEMS);
    }
    expect(hovers[0]!.columns.length).toBeGreaterThan(1_000);
  });

  it("thins the marks of a heatmap past the cap across both axes: every column and every row keeps marks, and the budget is used", () => {
    const rows: string[] = ["x,s,v"];
    for (let r = 0; r < 50; r++) for (let c = 0; c < 50; c++) rows.push(`c${c},r${r},${r + c}`);
    const { hover } = renderChart(readCsv(rows.join("\n")), { version: v, type: "heatmap", x: "x", series: "s", y: ["v"] });
    expect(hover.marks).toHaveLength(MAX_HOVER_ITEMS);
    expect(new Set(hover.marks.map((mark) => mark.y)).size).toBe(50);
    expect(new Set(hover.marks.map((mark) => mark.x)).size).toBe(50);
    // Each column keeps most of its cells, not none or half.
    const perColumn = new Map<number, number>();
    for (const mark of hover.marks) perColumn.set(mark.x, (perColumn.get(mark.x) ?? 0) + 1);
    expect(Math.min(...perColumn.values())).toBeGreaterThan(30);
  });
});
