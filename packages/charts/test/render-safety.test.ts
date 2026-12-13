// Column names, cells, titles and source links are user data. Whatever they hold, the SVG and the
// HTML table must stay well-formed markup made only of the package's own elements and attributes.

import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { CHART_TYPES, ChartError, type ChartSpec, readCsv, renderChart, tableFromCells } from "../src/index.ts";
import { readMarkup, walk } from "./markup-check.ts";

const HOSTILE = [
  '"><script>alert(1)</script>',
  "</text><foreignObject><div onload=x></div></foreignObject>",
  "' onmouseover='x",
  "<![CDATA[x]]>",
  "&lt;&amp;&#0;",
  "\u0000\u0007\ud800￿",
  "javascript:alert(1)",
];

function specFor(type: ChartSpec["type"], names: string[], text: string): ChartSpec {
  const [label, value, other, size] = names as [string, string, string, string];
  const base = { version: 1 as const, type, title: text, caption: text, alt: undefined, source: { name: text, url: text }, labels: true };
  switch (type) {
    case "scatter":
      return { ...base, x: value, y: [size], series: label };
    case "bubble":
      return { ...base, x: value, y: [size], size: value, series: label };
    case "histogram":
      return { ...base, x: value };
    case "heatmap":
      return { ...base, x: label, series: other, y: [value] };
    case "combo":
      return { ...base, x: label, y: [value, size] };
    case "table":
      return base;
    default:
      return { ...base, x: label, y: [value], series: other, colors: { [text.slice(0, 100)]: "#123456" } };
  }
}

/** Throws unless both outputs are safe markup; plain checks, since this runs per attribute. */
function checkOutput(svg: string, html: string): void {
  // readMarkup already refuses unknown elements, unknown or on* attributes, and unescaped text.
  for (const element of walk(readMarkup(svg, "svg"))) {
    if (element.attributes.has("href")) throw new Error("the SVG never links");
  }
  for (const element of walk(readMarkup(html, "html"))) {
    const href = element.attributes.get("href");
    if (href !== undefined && !/^https?:\/\//i.test(href)) throw new Error(`unsafe link ${href}`);
  }
}

describe("SVG and table output", () => {
  for (const type of CHART_TYPES) {
    it(`stays safe markup for a ${type} chart of hostile names and cells`, () => {
      const names = ["Label " + HOSTILE[0], "Value " + HOSTILE[1], "Group " + HOSTILE[2], "Size " + HOSTILE[3]];
      const rows = [names, ...HOSTILE.map((text, i) => [text, String(i + 1), HOSTILE[(i + 3) % HOSTILE.length]!, String(i * 2 + 1)])];
      const table = tableFromCells(rows, { header: true });
      for (const text of HOSTILE) {
        const out = renderChart(table, specFor(type, table.columns.map((column) => column.name), text));
        checkOutput(out.svg, out.table);
        // Hostile text appears only escaped: no element from it, and every attribute is checked above.
        expect(out.svg).not.toMatch(/<script|<foreignObject/i);
      }
    });
  }

  it("stays safe markup for any text in names, cells and titles", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...CHART_TYPES),
        fc.array(fc.string({ maxLength: 20 }), { minLength: 4, maxLength: 4 }),
        fc.array(fc.tuple(fc.string({ maxLength: 12 }), fc.integer({ min: -50, max: 50 }), fc.string({ maxLength: 6 }), fc.nat(40)), { minLength: 1, maxLength: 12 }),
        fc.string({ maxLength: 40 }),
        (type, header, body, text) => {
          const table = tableFromCells([header, ...body.map(([label, value, group, size]) => [label, String(value), group, String(size)])], { header: true });
          try {
            const out = renderChart(table, specFor(type, table.columns.map((column) => column.name), text));
            checkOutput(out.svg, out.table);
          } catch (error) {
            // A spec that does not fit the generated table is refused, never mis-drawn.
            expect(error).toBeInstanceOf(ChartError);
          }
        },
      ),
      { numRuns: propertyRuns() },
    );
  });

  it("replaces characters XML cannot carry", () => {
    const out = renderChart(readCsv("a,b\nx,1"), { version: 1, type: "table", title: "bell\u0007 and lone \ud800 surrogate" });
    expect(out.svg).toContain("bell� and lone � surrogate");
  });
});
