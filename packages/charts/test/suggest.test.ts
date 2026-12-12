import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { ChartError, parseChartSpec, readCsv, renderChart, suggestChart, tableFromCells } from "../src/index.ts";
import { countriesCsv, hoursCsv, latencyCsv, monthlyCsv, regionsCsv } from "./fixtures.ts";

const types = (csv: string) => suggestChart(readCsv(csv)).map((suggestion) => suggestion.spec.type);

describe("suggestChart", () => {
  it("suggests a line for values over time, and a KPI with its trend for a single measure", () => {
    expect(types(monthlyCsv)).toEqual(["line", "table"]);
    expect(suggestChart(readCsv(monthlyCsv))[0]!.spec).toMatchObject({ type: "line", x: "Month", y: ["Revenue", "Costs", "Margin"] });
    expect(types("Day,Visits\n2024-01-01,5\n2024-01-02,7")).toEqual(["line", "kpi", "area", "table"]);
  });

  it("suggests stacked columns for a measure by two labels, and columns for one", () => {
    const suggestions = suggestChart(readCsv(regionsCsv), { limit: 4 });
    expect(suggestions[0]!.spec).toMatchObject({ type: "column", x: "Product", series: "Region", stack: "stacked" });
    expect(suggestions.map((suggestion) => suggestion.spec.type)).toContain("column");
  });

  it("suggests a scatter plot and a bubble chart for three measures", () => {
    expect(types(countriesCsv)).toEqual(expect.arrayContaining(["column", "table"]));
    const numbersOnly = readCsv(countriesCsv.split("\r\n").map((line) => line.split("\t").slice(1, 4).join("\t")).join("\n"));
    expect(suggestChart(numbersOnly).map((suggestion) => suggestion.spec.type)).toEqual(["scatter", "bubble", "histogram", "table"]);
  });

  it("suggests a histogram for one measure and a KPI for one value", () => {
    expect(types(latencyCsv)).toEqual(["histogram", "table"]);
    expect(types("Total\n42")).toEqual(["kpi", "table"]);
  });

  it("suggests a line per group for years and a label", () => {
    const [first] = suggestChart(readCsv("Year,Country,GDP\n2022,FR,1\n2023,FR,2\n2022,DE,3\n2023,DE,4"));
    expect(first!.spec).toMatchObject({ type: "line", x: "Year", series: "Country", y: ["GDP"] });
  });

  it("always ends with the table, and every suggestion renders", () => {
    for (const csv of [monthlyCsv, regionsCsv, countriesCsv, latencyCsv, hoursCsv, "a\nx\ny"]) {
      const table = readCsv(csv);
      const suggestions = suggestChart(table);
      expect(suggestions.at(-1)!.spec.type).toBe("table");
      for (const { spec, reason } of suggestions) {
        expect(reason.length).toBeGreaterThan(10);
        expect(() => renderChart(table, spec)).not.toThrow();
      }
    }
  });

  it("only suggests specs that parse and render, whatever the column names", () => {
    const name = fc.oneof(fc.string({ maxLength: 4 }), fc.constant("n".repeat(200)), fc.constant("constructor"));
    const cell = fc.oneof(fc.constantFrom("1", "2.5", "2024-01-01", "x", "", "-3"), fc.string({ maxLength: 3 }));
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 4 }).chain((width) => fc.tuple(fc.array(name, { minLength: width, maxLength: width }), fc.array(fc.array(cell, { minLength: width, maxLength: width }), { minLength: 1, maxLength: 6 }))), ([header, rows]) => {
        const table = tableFromCells([header, ...rows], { header: true });
        for (const { spec } of suggestChart(table)) {
          expect(parseChartSpec(spec)).toEqual(spec);
          try {
            renderChart(table, spec);
          } catch (error) {
            if (!(error instanceof ChartError)) throw error;
          }
        }
      }),
      { numRuns: propertyRuns() },
    );
  });
});
