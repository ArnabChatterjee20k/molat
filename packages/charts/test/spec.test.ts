import { describe, expect, it } from "vitest";
import { ChartError, parseChartSpec } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

function codeOf(input: unknown): string {
  try {
    parseChartSpec(input);
  } catch (error) {
    if (error instanceof ChartError) return error.code;
    throw error;
  }
  return "no error";
}

describe("chart spec", () => {
  it("reads a full spec from JSON and returns only known fields", () => {
    const spec = parseChartSpec(
      JSON.stringify({
        version: 1,
        type: "column",
        x: "Region",
        y: ["Sales"],
        series: "Product",
        aggregate: "mean",
        filter: [{ column: "Year", op: "in", value: [2023, "2024"] }, { column: "Region", op: "present" }],
        sort: { by: "y", order: "desc" },
        stack: "percent",
        axes: { x: { title: "Region" }, y: { title: "Sales", zero: true } },
        format: { number: { style: "currency", decimals: 0, currency: "€" }, date: "MMM YYYY" },
        legend: "bottom",
        palette: "emphasis",
        highlight: "North",
        colors: { North: "#AA0000" },
        labels: true,
        title: "T",
        caption: "C",
        alt: "A",
        source: { name: "Ministry", url: "https://example.com/data.csv" },
      }),
    );
    expect(spec).toMatchObject({ type: "column", stack: "percent", colors: { North: "#aa0000" }, filter: [{ op: "in", value: [2023, "2024"] }, { op: "present" }] });
  });

  it("keeps fields it does not know, untouched, so a newer client's spec survives a round trip", () => {
    const text = '{"version":1,"type":"line","x":"Month","trend":{"kind":"linear","window":[1,2]},"axes":{"y":{"title":"Sales","grid":"dashed"}},"__proto__":{"polluted":true}}';
    const spec = parseChartSpec(text);
    expect(JSON.parse(JSON.stringify(spec))).toEqual(JSON.parse(text));
    expect(Object.getPrototypeOf(spec)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(parseChartSpec(JSON.stringify(spec))).toEqual(spec);
  });

  it("refuses unknown fields that are not plain, bounded JSON", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(codeOf({ version: 1, type: "line", future: cyclic })).toBe("invalid_spec");
    let deep: unknown = 1;
    for (let i = 0; i < 100; i++) deep = [deep];
    expect(codeOf({ version: 1, type: "line", future: deep })).toBe("invalid_spec");
    expect(codeOf({ version: 1, type: "line", future: () => 1 })).toBe("invalid_spec");
    expect(codeOf({ version: 1, type: "line", future: Array.from({ length: 100_000 }, () => 0) })).toBe("invalid_spec");
  });

  it("refuses a long sparse array in an unknown field quickly, with ChartError", () => {
    const sparse = (length: number) => ({ version: 1, type: "line", future: { list: new Array(length) } });
    codeOf(sparse(1e6));
    for (const length of [1e8, 2 ** 32 - 1]) {
      const { ms, value } = timeFastest(() => codeOf(sparse(length)));
      expect(value).toBe("invalid_spec");
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });

  it("counts kept unknown fields against the spec size limit when the spec arrives as an object", () => {
    const big = { version: 1, type: "column", x: "k", y: ["v"], extra: Array.from({ length: 4_095 }, () => "x".repeat(2_000)) };
    expect(codeOf(big)).toBe("invalid_spec");
    const wide = { version: 1, type: "column", x: "k", y: ["v"], extra: Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`k${i}`.padEnd(150, "x"), 1])) };
    expect(codeOf(wide)).toBe("invalid_spec");
    const escaped = { version: 1, type: "column", extra: Array.from({ length: 40 }, () => "\u0001".repeat(1_000)) };
    expect(codeOf(escaped)).toBe("invalid_spec");
    const fits = { version: 1, type: "column", x: "k", extra: Array.from({ length: 20 }, () => "x".repeat(2_000)) };
    expect(parseChartSpec(JSON.stringify(parseChartSpec(fits)))).toEqual(parseChartSpec(fits));
  });

  it("refuses other versions and bad values for known fields with ChartError", () => {
    expect(codeOf({ version: 2, type: "line" })).toBe("unsupported_version");
    expect(codeOf({ type: "line" })).toBe("invalid_spec");
    expect(codeOf({ version: 1, type: "radar" })).toBe("invalid_spec");
    expect(codeOf({ version: 1, type: "line", axes: { y: { title: 5 } } })).toBe("invalid_spec");
    expect(codeOf({ version: 1, type: "line", y: "Sales" })).toBe("invalid_spec");
    expect(codeOf({ version: 1, type: "line", bins: 1000 })).toBe("invalid_spec");
    expect(codeOf({ version: 1, type: "line", colors: { a: "red" } })).toBe("invalid_spec");
    expect(codeOf({ version: 1, type: "line", colors: { a: "#fff\" onload=\"x" } })).toBe("invalid_spec");
    expect(codeOf({ version: 1, type: "line", title: "x".repeat(3000) })).toBe("invalid_spec");
    expect(codeOf({ version: 1, type: "line", y: Array.from({ length: 33 }, () => "a") })).toBe("invalid_spec");
    expect(codeOf("{not json")).toBe("invalid_spec");
    expect(codeOf(`{"version":1,"type":"line","title":"${"x".repeat(70_000)}"}`)).toBe("invalid_spec");
    expect(codeOf(null)).toBe("invalid_spec");
    expect(codeOf([])).toBe("invalid_spec");
  });

  it("keeps series names like __proto__ and constructor as plain colour keys", () => {
    const spec = parseChartSpec(JSON.parse('{"version":1,"type":"line","colors":{"__proto__":"#010203","constructor":"#040506"}}'));
    expect(Object.getPrototypeOf(spec.colors)).toBeNull();
    expect(Object.keys(spec.colors!)).toEqual(["__proto__", "constructor"]);
    expect(codeOf(JSON.parse('{"version":1,"type":"line","axes":{"x":{"constructor":1}}}'))).toBe("no error");
  });

  it("reads deeply nested JSON without recursing into it", () => {
    const deep = `{"version":1,"type":"line","axes":${"[".repeat(20_000)}${"]".repeat(20_000)}}`;
    expect(codeOf(deep)).toBe("invalid_spec");
  });
});
