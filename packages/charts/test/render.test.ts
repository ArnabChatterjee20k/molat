import { describe, expect, it } from "vitest";
import { ChartError, CHART_TYPES, chartSizeIn, readCsv, renderChart } from "../src/index.ts";
import { gallery, monthlyCsv, regionsCsv, v } from "./fixtures.ts";
import { LIGHT_THEME } from "../src/theme.ts";
import { allText, readMarkup, walk } from "./markup-check.ts";

describe("every chart type", () => {
  it("has a fixture", () => {
    expect(new Set(gallery.map((item) => item.spec.type))).toEqual(new Set(CHART_TYPES));
  });

  for (const item of gallery) {
    describe(item.name, () => {
      const table = readCsv(item.csv);
      const light = renderChart(table, item.spec, { id: `chart-${item.name}` });

      it("matches its snapshot", async () => {
        await expect(light.svg).toMatchFileSnapshot(`__snapshots__/${item.name}.svg`);
      });

      it("is an image with a title, a description and a table of its values", () => {
        const svg = readMarkup(light.svg, "svg");
        expect(svg.attributes.get("role")).toBe("img");
        expect(svg.attributes.get("viewBox")).toMatch(/^0 0 \d+ \d+$/);
        expect(svg.attributes.has("width")).toBe(false);
        const [titleId, descId] = svg.attributes.get("aria-labelledby")!.split(" ");
        const title = svg.children.find((child) => child.name === "title")!;
        const desc = svg.children.find((child) => child.name === "desc")!;
        expect(title.attributes.get("id")).toBe(titleId);
        expect(desc.attributes.get("id")).toBe(descId);
        expect(title.text).toBe(item.spec.title);
        expect(desc.text.length).toBeGreaterThan(20);
        const html = readMarkup(light.table, "html");
        const headers = [...walk(html)].filter((element) => element.name === "th" && element.attributes.get("scope") === "col");
        expect(headers.length).toBeGreaterThan(0);
        expect([...walk(html)].filter((element) => element.name === "tr").length).toBeGreaterThan(1);
      });

      it("is the same every time, and differs between light and dark", () => {
        expect(renderChart(table, item.spec, { id: `chart-${item.name}` }).svg).toBe(light.svg);
        const dark = renderChart(table, item.spec, { id: `chart-${item.name}`, theme: "dark" }).svg;
        expect(dark).not.toBe(light.svg);
        expect(dark).toContain('fill="#191919"');
      });
    });
  }
});

describe("rendering rules", () => {
  const regions = readCsv(regionsCsv);
  const monthly = readCsv(monthlyCsv);

  it("keeps a series' colour when a filter removes another series", () => {
    const spec = { version: v, type: "line" as const, x: "Region", y: ["Sales"], series: "Product" };
    const all = renderChart(regions, spec).svg;
    const filtered = renderChart(regions, { ...spec, filter: [{ column: "Product", op: "ne" as const, value: "Laptops" }] }).svg;
    const strokeOf = (svg: string, name: string) => new RegExp(`stroke="(#[0-9a-f]{6})"[^>]*/><title>${name}</title>`).exec(svg)?.[1];
    expect(strokeOf(all, "Phones")).toMatch(/^#/);
    expect(strokeOf(all, "Tablets")).toMatch(/^#/);
    expect(strokeOf(filtered, "Phones")).toBe(strokeOf(all, "Phones"));
    expect(strokeOf(filtered, "Tablets")).toBe(strokeOf(all, "Tablets"));
  });

  it("folds series past eight into Other, drawn in the muted colour", () => {
    const rows = ["Day,Team,Hours", ...Array.from({ length: 12 }, (_, i) => `Mon,Team ${i},${i + 1}`)].join("\n");
    const out = renderChart(readCsv(rows), { version: v, type: "column", x: "Day", y: ["Hours"], series: "Team" });
    expect(out.table).toContain("<th scope=\"col\" dir=\"auto\">Other</th>");
    // Seven teams keep their colour; Teams 7 to 11 (8 + 9 + 10 + 11 + 12 hours) fold into Other.
    expect(out.table).toContain("<th scope=\"col\" dir=\"auto\">Team 6</th><th scope=\"col\" dir=\"auto\">Other</th>");
    expect(out.table).toContain("<td class=\"number\">50</td>");
    expect(out.svg).toContain("#8a8a8a");
  });

  it("sizes a chart to a wide space, and leaves charts with their own shape alone", () => {
    const { width, height } = chartSizeIn("line", { width: 1100, height: 440 });
    expect(width! / height!).toBeCloseTo(2.5, 2);
    expect(width).toBeCloseTo(640);
    // A very low space keeps room for labels.
    expect(chartSizeIn("column", { width: 1200, height: 100 }).height).toBeGreaterThanOrEqual(220);
    expect(chartSizeIn("pie", { width: 1100, height: 440 })).toEqual({});
    expect(chartSizeIn("line", { width: 0, height: 440 })).toEqual({});
  });

  it("aggregates rows that share an x value", () => {
    const sum = renderChart(regions, { version: v, type: "column", x: "Product", y: ["Units"] }).table;
    const mean = renderChart(regions, { version: v, type: "column", x: "Product", y: ["Units"], aggregate: "mean" }).table;
    const count = renderChart(regions, { version: v, type: "column", x: "Product", aggregate: "count" }).table;
    expect(sum).toContain("<th scope=\"row\" dir=\"auto\">Laptops</th><td class=\"number\">130</td>");
    expect(mean).toContain("<th scope=\"row\" dir=\"auto\">Laptops</th><td class=\"number\">26</td>");
    expect(count).toContain("<th scope=\"row\" dir=\"auto\">Laptops</th><td class=\"number\">5</td>");
  });

  it("formats axes in one style and dates by their spacing", () => {
    const svg = renderChart(monthly, { version: v, type: "line", x: "Month", y: ["Revenue"] }).svg;
    expect(svg).toContain(">$75K<");
    expect(svg).not.toMatch(/>\$\d{2},\d{3}</);
    expect(svg).toContain(">Jan 2024<");
  });

  it("names lines at their ends instead of a legend when the ends sit apart", () => {
    const svg = renderChart(monthly, { version: v, type: "line", x: "Month", y: ["Revenue", "Costs"] }).svg;
    expect(svg).toContain(">Revenue</text>");
    expect(svg).not.toContain('<rect x="16" y="');
  });

  it("thins a 100k-row line to about two points per pixel", () => {
    const rows = ["t,v", ...Array.from({ length: 100_000 }, (_, i) => `${i},${Math.sin(i / 500) * 100 + (i % 97)}`)].join("\n");
    const svg = renderChart(readCsv(rows), { version: v, type: "line", x: "t", y: ["v"] }).svg;
    const points = (/<path d="([^"]+)" fill="none"/.exec(svg)?.[1] ?? "").split(/[ML]/).length - 1;
    expect(points).toBeGreaterThan(500);
    expect(points).toBeLessThan(1_300);
  });

  it("links the source only when its URL is safe", () => {
    const safe = renderChart(regions, { version: v, type: "table", source: { name: "Stats", url: "https://example.com/" } }).table;
    const unsafe = renderChart(regions, { version: v, type: "table", source: { name: "Stats", url: "java\tscript:alert(1)" } }).table;
    expect(safe).toContain('<a href="https://example.com/" rel="noopener noreferrer"><bdi>Stats</bdi></a>');
    expect(unsafe).not.toContain("<a ");
    expect(unsafe).toContain("Source: <bdi>Stats</bdi>");
  });

  it("explains a spec that does not fit the table with ChartError", () => {
    const code = (run: () => unknown) => {
      try {
        run();
        return "no error";
      } catch (error) {
        return error instanceof ChartError ? error.code : String(error);
      }
    };
    expect(code(() => renderChart(regions, { version: v, type: "line", x: "Nope", y: ["Sales"] }))).toBe("unknown_column");
    expect(code(() => renderChart(regions, { version: v, type: "line", x: "Region", y: ["Product"] }))).toBe("wrong_column_type");
    expect(code(() => renderChart(regions, { version: v, type: "column", x: "Region", y: ["Sales"], axes: { y: { scale: "log" } } }))).toBe("invalid_spec");
    expect(code(() => renderChart(regions, { version: v, type: "combo", x: "Region", y: ["Sales"] }))).toBe("invalid_spec");
    expect(code(() => renderChart(regions, { version: v, type: "bubble", x: "Sales", y: ["Units"] }))).toBe("invalid_spec");
    expect(code(() => renderChart(regions, { version: v, type: "scatter", x: "Sales", y: ["Units"], axes: { y: { scale: "log" } }, filter: [{ column: "Units", op: "lt", value: 0 }] }))).toBe("no error");
    expect(code(() => renderChart(regions, { version: v, type: "line", x: "Region", y: ["Sales"], filter: [{ column: "Sales", op: "gt", value: "lots" }] }))).toBe("invalid_spec");
    expect(code(() => renderChart(regions, { version: 3, type: "line" }))).toBe("unsupported_version");
  });

  it("says so when a filter leaves nothing to draw", () => {
    const out = renderChart(regions, { version: v, type: "column", x: "Region", y: ["Sales"], filter: [{ column: "Region", op: "eq", value: "Mars" }] });
    expect(allText(readMarkup(out.svg, "svg"))).toContain("No data");
  });
});

describe("data edge cases", () => {
  const linePaths = (svg: string) => [...svg.matchAll(/<path d="([^"]+)" fill="none" stroke="#/g)].map((match) => match[1]!);
  const xsOf = (d: string) => [...d.matchAll(/[ML]([\d.-]+) /g)].map((match) => Number(match[1]));
  const cellAfter = (html: string, label: string) => new RegExp(`${label}</t[hd]><td class="number">([^<]*)<`).exec(html)?.[1];

  it("joins the points of series measured at different x values", () => {
    const table = readCsv("t,s,v\n1,A,1\n2,B,5\n3,A,2\n4,B,6\n5,A,3\n6,B,7\n");
    const paths = linePaths(renderChart(table, { version: v, type: "line", x: "t", y: ["v"], series: "s" }).svg);
    expect(paths).toHaveLength(2);
    for (const d of paths) expect(d).toMatch(/^M[^M]*L[^M]*L/);
  });

  it("keeps a gap where a split series' own value is missing", () => {
    const table = readCsv("t,s,v\n1,A,1\n2,A,2\n3,A,\n4,A,4\n5,A,5\n1,B,2\n2,B,2\n3,B,2\n4,B,2\n5,B,2\n");
    const [a] = linePaths(renderChart(table, { version: v, type: "line", x: "t", y: ["v"], series: "s" }).svg);
    expect(a!.split("M")).toHaveLength(3);
  });

  it("draws numeric x left to right whatever the sort", () => {
    const table = readCsv("t,v\n1,5\n2,1\n3,9\n4,3\n");
    for (const sort of [{ by: "y" as const }, { by: "x" as const, order: "desc" as const }]) {
      const out = renderChart(table, { version: v, type: "line", x: "t", y: ["v"], sort });
      const xs = xsOf(linePaths(out.svg)[0]!);
      expect(xs).toEqual([...xs].sort((a, b) => a - b));
      expect(out.alt).not.toContain("from 4 to 1");
    }
  });

  it("counts every value in a histogram, including the minimum and values on a bin edge", () => {
    const out = renderChart(readCsv("v\n1.7\n1.7\n2.5\n3.4\n"), { version: v, type: "histogram", x: "v", bins: 20 });
    const counts = [...out.table.matchAll(/<td class="number">(\d+)<\/td>/g)].map((match) => Number(match[1]));
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(4);
    expect(cellAfter(out.table, "2.5 to 2.6")).toBe("1");
  });

  it("starts the first histogram bin at the data for values with many digits", () => {
    const values = Array.from({ length: 30 }, (_, i) => 1_234_567_890_123_456 + i * 4);
    const out = renderChart(readCsv(`v\n${values.join("\n")}\n`), { version: v, type: "histogram", x: "v" });
    const counts = [...out.table.matchAll(/<td class="number">(\d+)<\/td>/g)].map((match) => Number(match[1]));
    expect(counts[0]).toBeGreaterThan(0);
    expect(counts.length).toBeLessThan(60);
    const ranges = [...out.table.matchAll(/<th scope="row"[^>]*>([^<]+)<\/th>/g)].map((match) => match[1]);
    expect(new Set(ranges).size).toBe(ranges.length);
  });

  it("covers every value with at most 200 bins when many bins are asked for", () => {
    const out = renderChart(readCsv(`v\n${Array.from({ length: 281 }, (_, i) => i).join("\n")}\n`), { version: v, type: "histogram", x: "v", bins: 200 });
    const ranges = [...out.table.matchAll(/<th scope="row"[^>]*>(?:<bdi>)?([^<]+)/g)].map((match) => match[1]!);
    expect(ranges.length).toBeLessThanOrEqual(200);
    expect(Number(ranges.at(-1)!.split(" to ")[1]!.replaceAll(",", ""))).toBeGreaterThan(280);
  });

  it("stacks 100% charts with negative values below zero, as signed shares of the whole", () => {
    const columns = renderChart(readCsv("x,a,b\nA,-50,150\n"), { version: v, type: "column", x: "x", y: ["a", "b"], stack: "percent" });
    expect(columns.svg).toContain("<title>A, a: -50 (-25%)</title>");
    expect(columns.svg).toContain("<title>A, b: 150 (75%)</title>");
    expect(columns.svg).toMatch(/>-25%<\/text>|>-20%<\/text>/);
    const areas = renderChart(readCsv("x,a,b\n1,-50,150\n2,-50,150\n"), { version: v, type: "area", x: "x", y: ["a", "b"], stack: "percent" });
    expect(areas.svg).toMatch(/>-25%<\/text>|>-20%<\/text>/);
  });

  it("refuses a histogram whose range is too large for a number with ChartError", () => {
    const table = readCsv("v\n-1e308\n1e308\n");
    for (const bins of [undefined, 200]) {
      const error = (() => {
        try {
          renderChart(table, { version: v, type: "histogram", x: "v", ...(bins ? { bins } : {}) });
        } catch (caught) {
          return caught;
        }
        return undefined;
      })();
      expect(error).toBeInstanceOf(ChartError);
      expect((error as ChartError).code).toBe("value_out_of_range");
    }
  });

  it("shows sums too large for a number as too large, never as a value", () => {
    const table = readCsv("k,v\na,1e308\na,1e308\nb,5\nc,3\n");
    const columns = renderChart(table, { version: v, type: "column", x: "k", y: ["v"] });
    expect(columns.table).toContain(">too large<");
    expect(columns.svg).toContain("1 value too large to draw left out.");
    expect(columns.svg).not.toMatch(/>[^<]*\dT</);
    const pie = renderChart(table, { version: v, type: "pie", x: "k", y: ["v"] });
    expect(pie.svg).toContain("1 value too large to draw left out.");
    expect(pie.alt).not.toContain(" 0%");
  });

  it("isolates user text in the alt text and the data table", () => {
    const out = renderChart(readCsv("x,s,v\nA,\u202Eabc,1\nA,def,2\n"), { version: v, type: "column", x: "x", y: ["v"], series: "s", title: "T" });
    expect(out.alt).toContain("\u2068\u202Eabc\u2069, \u2068def\u2069");
    expect(out.table).toContain("<caption><bdi>T</bdi></caption>");
    expect(out.table).toMatch(/<th scope="col" dir="auto">/);
  });

  it("refuses a combo chart with more y columns than it draws", () => {
    const names = Array.from({ length: 9 }, (_, i) => `m${i}`);
    const table = readCsv(`x,${names.join(",")}\na,${names.map((_, i) => i + 1).join(",")}\n`);
    const render = () => renderChart(table, { version: v, type: "combo", x: "x", y: names });
    expect(render).toThrow(ChartError);
    expect(render).toThrow(/at most 8/);
  });

  it("labels a mixed-sign stack's total once", () => {
    const out = renderChart(readCsv("x,a,b\nA,10,-30\n"), { version: v, type: "column", x: "x", y: ["a", "b"], stack: "stacked", labels: true });
    // Value labels sit centred on the bar; the axis tick for -20 is right-aligned.
    expect(out.svg.match(/<text[^>]*text-anchor="middle"[^>]*>-20<\/text>/g)).toHaveLength(1);
  });

  it("does not report a missing value as zero at the end of a stacked area", () => {
    const out = renderChart(readCsv("x,s,v\n1,a,1\n1,b,2\n2,a,3\n"), { version: v, type: "area", x: "x", y: ["v"], series: "s", stack: "stacked" });
    expect(out.svg).not.toContain("<title>b, 2: 0</title>");
  });

  it("gives charts of different data different ids", () => {
    const spec = { version: v, type: "column" as const, x: "x", y: ["v"] };
    const idOf = (csv: string) => /aria-labelledby="([^"]+)"/.exec(renderChart(readCsv(csv), spec).svg)?.[1];
    expect(idOf("x,v\na,1\n")).not.toBe(idOf("x,v\na,99\n"));
  });

  it("names an unnamed source by its address", () => {
    const out = renderChart(readCsv(monthlyCsv), { version: v, type: "line", x: "Month", y: ["Revenue"], source: { name: "", url: "https://example.com/data" } });
    expect(out.table).toContain("><bdi>https://example.com/data</bdi></a>");
    expect(out.svg).toContain("Source: https://example.com/data");
  });

  it("folds pie slices with the spec's aggregate, leaving out values at or below zero", () => {
    const rows = (pairs: [string, number][]) => readCsv(["k,v", ...pairs.map(([k, value]) => `${k},${value}`)].join("\n"));
    const means = renderChart(rows([["a", 10], ["b", 9], ["c", 8], ["d", 7], ["e", 6], ["f", 4], ["g", 3], ["h", 2]]), { version: v, type: "pie", x: "k", y: ["v"], aggregate: "mean" });
    expect(cellAfter(means.table, "Other")).toBe("3");
    const mixed = renderChart(rows([["a", 10], ["b", 9], ["c", 8], ["d", 7], ["e", 6], ["f", 5], ["g", 4], ["h", -4]]), { version: v, type: "pie", x: "k", y: ["v"] });
    expect(cellAfter(mixed.table, "Other")).toBe("9");
    expect(mixed.svg).toContain("1 value at or below zero left out.");
  });

  describe("a real name that reads as Other", () => {
    const letters = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    const swatchOf = (svg: string, name: string) => new RegExp(`fill="(#[0-9a-f]{6})"/><text[^>]*>${name}</text>`).exec(svg)?.[1];

    it.each(["Other", " other ", "OTHER"])("keeps its own colour in a pie, and the folded slice gets another name: %j", (real) => {
      const table = readCsv(`k,v\n"${real}",50\n${letters.map((k, i) => `${k},${20 - i}`).join("\n")}\n`);
      const name = String(table.columns[0]!.values[0]);
      const { svg, table: html, alt, hover } = renderChart(table, { version: v, type: "pie", x: "k", y: ["v"], title: "T" });
      expect(cellAfter(html, name)).toBe("50");
      expect(cellAfter(html, "All others")).toBe("70");
      expect(swatchOf(svg, name)).toBe(LIGHT_THEME.series[0]);
      expect(swatchOf(svg, "All others")).toBe(LIGHT_THEME.muted);
      expect(svg).toContain("<title>All others: 70 (");
      expect(alt).toContain(`Largest: \u2068${name}\u2069`);
      const marks = new Map(hover.marks.map((mark) => [mark.heading, mark.lines[0]!.color]));
      expect(marks.get(name)).toBe(LIGHT_THEME.series[0]);
      expect(marks.get("All others")).toBe(LIGHT_THEME.muted);
      expect(marks.size).toBe(6);
    });

    it("keeps its own colour in a pie that folds nothing", () => {
      const { svg } = renderChart(readCsv("k,v\nOther,3\na,2\n"), { version: v, type: "pie", x: "k", y: ["v"] });
      expect(swatchOf(svg, "Other")).toBe(LIGHT_THEME.series[0]);
    });

    it("gives the folded slice another name when the real one is in it", () => {
      const { table } = renderChart(readCsv(`k,v\n${letters.map((k, i) => `${k},${20 - i}`).join("\n")}\nOther,1\n`), { version: v, type: "pie", x: "k", y: ["v"] });
      expect(cellAfter(table, "All others")).toBe("55");
    });

    it("keeps apart from the folded series in columns and scatter plots, in the legend, table, alt text and hover text", () => {
      const names = ["Other", ...letters];
      const columns = renderChart(readCsv(`x,s,y\n${names.map((name, i) => `1,${name},${i + 1}`).join("\n")}\n`), { version: v, type: "column", x: "x", y: ["y"], series: "s", title: "T" });
      expect(swatchOf(columns.svg, "Other")).toBe(LIGHT_THEME.series[0]);
      expect(swatchOf(columns.svg, "All others")).toBe(LIGHT_THEME.muted);
      expect([...columns.table.matchAll(/<th scope="col"[^>]*>([^<]*)</g)].map((match) => match[1]).filter((name) => /other/i.test(name!))).toEqual(["Other", "All others"]);
      expect(columns.alt).toContain("\u2068Other\u2069");
      expect(columns.alt).toContain("\u2068All others\u2069");
      const scatter = renderChart(readCsv(`x,s,y\n${names.map((name, i) => `${i},${name},${i + 1}`).join("\n")}\n`), { version: v, type: "scatter", x: "x", y: ["y"], series: "s", title: "T" });
      expect(new Set(scatter.hover.marks.map((mark) => mark.heading))).toEqual(new Set(["Other", "a", "b", "All others"]));
      expect(cellAfter(scatter.table, "0")).toBe("1");
      expect(scatter.svg).toContain("<title>All others: x 3, y 4</title>");
    });

    it("takes the colour the spec gives its own name", () => {
      const table = readCsv(`k,v\nOther,50\n${letters.map((k, i) => `${k},${20 - i}`).join("\n")}\n`);
      const { svg } = renderChart(table, { version: v, type: "pie", x: "k", y: ["v"], colors: { Other: "#123456", "All others": "#654321" } });
      expect(swatchOf(svg, "Other")).toBe("#123456");
      expect(swatchOf(svg, "All others")).toBe("#654321");
    });
  });

  it("reads filter values the way the column was read", () => {
    const days = readCsv("Day;V\n01/02/2024;1\n01/06/2024;2\n15/06/2024;3\n");
    const fromJune = renderChart(days, { version: v, type: "table", y: ["Day", "V"], filter: [{ column: "Day", op: "gte", value: "01/06/2024" }] });
    expect(fromJune.table.split("<tr>").length - 2).toBe(2);
    const amounts = readCsv("N;V\n1.234;1\n2.000;2\n500;3\n");
    const large = renderChart(amounts, { version: v, type: "table", y: ["N", "V"], filter: [{ column: "N", op: "gt", value: "1.000" }] });
    expect(large.table.split("<tr>").length - 2).toBe(2);
    // A dotted operand the column's separator cannot read is read with a decimal point.
    const rowsAbove = (csv: string, value: string) =>
      renderChart(readCsv(csv), { version: v, type: "table", y: ["N", "V"], filter: [{ column: "N", op: "gt", value }] }).table.split("<tr>").length - 2;
    expect(rowsAbove("N;V\n1,5;1\n3;2\n5;3\n", "2.5")).toBe(2);
    expect(rowsAbove("N;V\n1;1\n3;2\n5;3\n", "2,5")).toBe(2);
    // An operand that reads both ways follows the separator the column's own numbers were read with.
    expect(rowsAbove("N;V\n1.5;1\n2.25;2\n1600;3\n", "1.500")).toBe(2);
    expect(rowsAbove('N,V\n"1,5",1\n"2,25",2\n1600,3\n', "1,500")).toBe(2);
  });
});
