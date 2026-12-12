import { describe, expect, it } from "vitest";
import { ChartError, CHART_TYPES, readCsv, renderChart } from "../src/index.ts";
import { gallery, monthlyCsv, regionsCsv, v } from "./fixtures.ts";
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
    expect(strokeOf(filtered, "Phones")).toBe(strokeOf(all, "Phones"));
    expect(strokeOf(filtered, "Tablets")).toBe(strokeOf(all, "Tablets"));
  });

  it("folds series past eight into Other, drawn in the muted colour", () => {
    const rows = ["Day,Team,Hours", ...Array.from({ length: 12 }, (_, i) => `Mon,Team ${i},${i + 1}`)].join("\n");
    const out = renderChart(readCsv(rows), { version: v, type: "column", x: "Day", y: ["Hours"], series: "Team" });
    expect(out.table).toContain("<th scope=\"col\">Other</th>");
    // Seven teams keep their colour; Teams 7 to 11 (8 + 9 + 10 + 11 + 12 hours) fold into Other.
    expect(out.table).toContain("<th scope=\"col\">Team 6</th><th scope=\"col\">Other</th>");
    expect(out.table).toContain("<td class=\"number\">50</td>");
    expect(out.svg).toContain("#a3a3a3");
  });

  it("aggregates rows that share an x value", () => {
    const sum = renderChart(regions, { version: v, type: "column", x: "Product", y: ["Units"] }).table;
    const mean = renderChart(regions, { version: v, type: "column", x: "Product", y: ["Units"], aggregate: "mean" }).table;
    const count = renderChart(regions, { version: v, type: "column", x: "Product", aggregate: "count" }).table;
    expect(sum).toContain("<th scope=\"row\">Laptops</th><td class=\"number\">130</td>");
    expect(mean).toContain("<th scope=\"row\">Laptops</th><td class=\"number\">26</td>");
    expect(count).toContain("<th scope=\"row\">Laptops</th><td class=\"number\">5</td>");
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
    expect(safe).toContain('<a href="https://example.com/" rel="noopener noreferrer">Stats</a>');
    expect(unsafe).not.toContain("<a ");
    expect(unsafe).toContain("Source: Stats");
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
