import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { ChartError } from "../src/error.ts";
import { readCsv, renderChart } from "../src/index.ts";
import { nameOfFoldedRest } from "../src/prepare.ts";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { largestTriangleThreeBuckets } from "../src/downsample.ts";
import { compactNumber, distinctLabels, formatDate, formatNumber, plainNumber } from "../src/format.ts";
import { linearTicks, logTicks, timeTicks } from "../src/scale.ts";
import { histogramBins } from "../src/render/bars.ts";
import { escapeText, fitText, num, textWidth } from "../src/svg.ts";
import { DARK_THEME, inkOn, LIGHT_THEME, PAGE_THEME } from "../src/theme.ts";

describe("ticks", () => {
  it("picks 1, 2 or 5 times a power of ten and covers the data", () => {
    expect(linearTicks(0, 9_587, 5)).toMatchObject({ min: 0, max: 10_000, values: [0, 2_000, 4_000, 6_000, 8_000, 10_000] });
    expect(linearTicks(0.1, 0.3, 4).values).toEqual([0.1, 0.15, 0.2, 0.25, 0.3]);
    const flat = linearTicks(5, 5, 4);
    expect(flat.min).toBeLessThan(5);
    expect(flat.max).toBeGreaterThan(5);
    expect(linearTicks(2019, 2024, 10, true).values.every(Number.isInteger)).toBe(true);
    fc.assert(
      fc.property(fc.double({ min: -1e9, max: 1e9, noNaN: true }), fc.double({ min: -1e9, max: 1e9, noNaN: true }), fc.integer({ min: 2, max: 10 }), (a, b, count) => {
        const [low, high] = a <= b ? [a, b] : [b, a];
        const ticks = linearTicks(low, high, count);
        expect(ticks.min).toBeLessThanOrEqual(low);
        expect(ticks.max).toBeGreaterThanOrEqual(high);
        expect(ticks.values.length).toBeLessThanOrEqual(52);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("returns for spans so small their power of ten underflows to zero", () => {
    expect(linearTicks(-5e-324, 5e-324, 2).values.length).toBeLessThanOrEqual(52);
    expect(linearTicks(-5e-324, 0, 2).min).toBeLessThanOrEqual(-5e-324);
  });

  it("puts log ticks on powers of ten", () => {
    expect(logTicks(800, 60_000).values).toEqual([100, 1_000, 10_000, 100_000]);
    expect(logTicks(3, 40).values).toEqual([1, 2, 5, 10, 20, 50, 100]);
  });

  it("puts time ticks on calendar boundaries", () => {
    const year = timeTicks(Date.UTC(2020, 0, 1), Date.UTC(2024, 0, 1), 5);
    expect(year.format).toBe("YYYY");
    expect(year.values.map((value) => new Date(value).getUTCFullYear())).toEqual([2020, 2021, 2022, 2023, 2024]);
    const months = timeTicks(Date.UTC(2024, 0, 15), Date.UTC(2024, 11, 1), 6);
    expect(months.format).toBe("MMM YYYY");
    expect(months.values.every((value) => new Date(value).getUTCDate() === 1)).toBe(true);
    expect(timeTicks(0, 6 * 3_600_000, 6).format).toBe("HH:mm");
  });
});

describe("ticks near the limits of numbers", () => {
  it("stays finite and bounded for values near the largest number", () => {
    for (const [min, max] of [[0, 1.7e308], [-1.7e308, 0], [-1.7e308, 1.7e308]] as const) {
      const ticks = linearTicks(min, max, 5);
      expect(ticks.values.length).toBeGreaterThan(0);
      expect(ticks.values.length).toBeLessThan(20);
      for (const value of [...ticks.values, ticks.min, ticks.max]) expect(Number.isFinite(value)).toBe(true);
    }
  });

  it("labels a time axis shorter than a minute", () => {
    const at = Date.UTC(2024, 0, 1, 10, 0, 10);
    const ticks = timeTicks(at, at + 40_000, 5);
    expect(ticks.values.length).toBeGreaterThan(1);
    expect(formatDate(ticks.values[0]!, ticks.format)).toMatch(/^10:00:\d\d$/);
  });

  it("moves up a unit when rounding reaches a thousand", () => {
    expect(compactNumber(999_950)).toBe("1M");
    expect(compactNumber(999_999_999)).toBe("1B");
    expect(compactNumber(999_940)).toBe("999.9K");
    expect(compactNumber(-999_950)).toBe("-1M");
    expect(compactNumber(999.96)).toBe("1K");
    expect(compactNumber(999.94)).toBe("999.9");
  });
});

describe("spans at or below float precision", () => {
  /** The number `steps` float steps from `value`. */
  const floatStepsFrom = (value: number, steps: number): number => {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value);
    view.setBigInt64(0, view.getBigInt64(0) + BigInt(steps));
    return view.getFloat64(0);
  };
  /** Two values at most 1,000 float steps apart, of any size and sign. */
  const closePair = fc
    .tuple(fc.oneof(fc.double({ min: -1e300, max: 1e300, noNaN: true }), fc.constantFrom(1e20, -1e20, 2 ** 53, -(2 ** 53), 2 ** 53 - 1, 1e21, 1e-12, 1, 5e-324)), fc.integer({ min: 0, max: 1_000 }))
    .map(([value, steps]) => [value, floatStepsFrom(value, steps)].sort((a, b) => a - b) as [number, number]);
  const examples: [[number, number]][] = [[[1e20, 1e20]], [[-1e20, -1e20]], [[2 ** 53, 2 ** 53]], [[2 ** 53 - 1, 2 ** 53 + 2]], [[-(2 ** 53) - 2, -(2 ** 53)]], [[0, 5e-324]], [[1e-12, 3e-12]], [[1e21, 1e21]], [[-6.125619670607976e-308, -6.125619670607773e-308]], [[1.794850720212183e-308, 1.7948507202123655e-308]], [[-6.793675151205277e-305, -6.793675151205053e-305]], [[3.2995242005426106e-298, 3.2995242005427073e-298]], [[-1.3513429610000193e-296, -1.351342961e-296]], [[1.20934576895509e-309, 1.20934576895516e-309]], [[1.1684031033297146e-299, 1.1684031033297963e-299]]];

  /** Each bin's label and the axis labels under the bars, as a reader sees them. */
  const histogramText = (values: readonly number[]) => {
    const { table, svg } = renderChart(readCsv(`v\n${values.join("\n")}\n`), { version: 1, type: "histogram", x: "v" });
    return { ranges: [...table.matchAll(/<th scope="row"[^>]*>([^<]+)<\/th>/g)].map((match) => match[1]!), svg };
  };

  it("spreads ticks that rise, never repeat and cover the values", () => {
    fc.assert(
      fc.property(closePair, fc.integer({ min: 2, max: 10 }), fc.boolean(), ([low, high], count, wholeNumbers) => {
        const ticks = linearTicks(low, high, count, wholeNumbers);
        expect(ticks.min).toBeLessThanOrEqual(low);
        expect(ticks.max).toBeGreaterThanOrEqual(high);
        expect(ticks.max).toBeGreaterThan(ticks.min);
        expect(ticks.values.length).toBeGreaterThan(1);
        expect(ticks.values.length).toBeLessThanOrEqual(52);
        for (let i = 1; i < ticks.values.length; i++) {
          const gap = ticks.values[i]! - ticks.values[i - 1]!;
          expect(gap).toBeGreaterThan(ticks.step * 0.5);
          expect(gap).toBeLessThan(ticks.step * 1.5);
        }
      }),
      { numRuns: propertyRuns(), examples: examples.flatMap(([pair]) => [2, 3, 5, 6, 7, 8].map((count): [[number, number], number, boolean] => [pair, count, false])) },
    );
  });

  it.each([1e-310, 1e-307, 1e-299, 1e-295])("spreads ticks over values near %d, not over a larger range", (size) => {
    const ticks = linearTicks(0, 9 * size, 5);
    expect(ticks.max).toBeLessThan(11 * size);
    expect(ticks.values.length).toBeGreaterThan(4);
  });

  it("gives every histogram bin two different edges, in numbers and in words", () => {
    fc.assert(
      fc.property(closePair, (values) => {
        const { start, step, counts } = histogramBins(values, 5);
        expect(counts.reduce((sum, count) => sum + count, 0)).toBe(2);
        for (let i = 0; i < counts.length; i++) expect(start + (i + 1) * step).toBeGreaterThan(start + i * step);
        const { ranges, svg } = histogramText(values);
        expect(ranges).toHaveLength(counts.length);
        for (const range of ranges) {
          const [from, to] = range.split(" to ");
          expect(from).not.toBe(to);
        }
        expect(new Set(ranges).size).toBe(ranges.length);
        expect(svg).not.toMatch(/NaN|Infinity/);
      }),
      { numRuns: propertyRuns(), examples },
    );
  });

  it("writes labels a person can read for equal, close and tiny values", () => {
    expect(histogramText([1e20, 1e20]).ranges).toEqual(["100,000,000,000,000,000,000 to 101,000,000,000,000,000,000"]);
    expect(histogramText([1e21, 1e21]).ranges).toEqual(["1.00e+21 to 1.01e+21"]);
    expect(histogramText([2 ** 53, 2 ** 53 + 2]).ranges).toEqual(["9,007,199,254,740,992 to 9,007,199,254,740,994"]);
    expect(histogramText([1e-12, 3e-12]).ranges[0]).toBe("1.0e-12 to 1.5e-12");
    expect(histogramText([1.79e308, 1.79e308]).ranges).toEqual(["1.78e+308 to 1.80e+308"]);
    // Whole numbers would name these bins "100 to 100".
    expect(histogramText([100.1, 100.5, 100.9]).ranges.slice(0, 2)).toEqual(["100 to 100.2", "100.2 to 100.4"]);
  });

  describe("labels under a number axis", () => {
    /** The labels with the room each takes, digits at the 0.65em they have in common system fonts. */
    const axisLabels = (values: readonly number[], width: number, type: "histogram" | "scatter" = "histogram") => {
      const { svg } = renderChart(readCsv(`v,y\n${values.map((value) => `${value},1`).join("\n")}\n`), { version: 1, type, x: "v", ...(type === "scatter" ? { y: ["y"] } : {}) }, { width });
      const texts = [...svg.matchAll(/<text x="([\d.]+)" y="([\d.]+)"[^>]*text-anchor="(start|middle|end)"[^>]*tabular-nums[^>]*>([^<]+)<\/text>/g)];
      const bottom = Math.max(...texts.map((match) => Number(match[2])));
      return texts.filter((match) => Number(match[2]) === bottom).map(([, x, , anchor, label]) => {
        const size = [...label!].reduce((sum, char) => sum + (/\d/.test(char) ? 0.65 * 11 : textWidth(char, 11)), 0);
        const left = Number(x) - (anchor === "start" ? 0 : anchor === "middle" ? size / 2 : size);
        return { label: label!, left, right: left + size };
      });
    };
    const expectApart = (labels: ReturnType<typeof axisLabels>) => {
      for (let i = 1; i < labels.length; i++) expect(labels[i]!.left - labels[i - 1]!.right).toBeGreaterThan(1.8);
    };

    it("keep the end of the axis: a neighbour it would touch goes instead", () => {
      const labels = axisLabels([18_000, 45_000, 72_000, 90_000], 640);
      expect(labels.map(({ label }) => label)).toEqual(["10,000", "20,000", "30,000", "40,000", "50,000", "60,000", "70,000", "80,000", "100,000"]);
      expectApart(labels);
      expect(axisLabels([1_000, 450_000], 390).at(-1)!.label).toBe("500,000");
      expect(axisLabels([1_000, 900_000], 390).at(-1)!.label).toBe("1,000,000");
    });

    it("keep the second one next to a first one moved inward, when they don't touch", () => {
      const labels = axisLabels([-135_000, -156_000, 164_000, 424_000], 470, "scatter");
      expect(labels.map(({ label }) => label)).toEqual(["-200K", "-100K", "0", "100K", "200K", "300K", "400K", "500K"]);
      expectApart(labels);
    });

    it("never touch and always reach the end of the axis, at any width", () => {
      for (let width = 300; width <= 900; width += 7) {
        const labels = axisLabels([18_000, 45_000, 72_000, 90_000], width);
        expectApart(labels);
        if (width > 400) expect(labels.at(-1)!.label).toBe("100,000");
      }
    });

    it("never cover each other when they are long", () => {
      const labels = axisLabels([1e20, 1e20], 480);
      expect(labels.length).toBeGreaterThan(1);
      expectApart(labels);
    });
  });

  it("writes the half years between bins of years, without a comma", () => {
    expect(histogramText([2001, 2002, 2003]).ranges).toEqual(["2001 to 2001.5", "2001.5 to 2002", "2002 to 2002.5", "2002.5 to 2003", "2003 to 2003.5"]);
    // The same number with and without a separator is one label.
    expect(distinctLabels([2001.5, 2002], 0.5, (value, { decimals }) => (decimals === undefined ? (value === 2002 ? "2002" : "2,002") : value.toFixed(decimals)))).toEqual(["2001.5", "2002.0"]);
  });

  it("keeps the decimals and the compact style a spec asks for", () => {
    const table = readCsv("v\n100.1\n100.9\n");
    for (const number of [{ decimals: 0 }, { style: "compact" as const, decimals: 0 }]) {
      expect(renderChart(table, { version: 1, type: "histogram", x: "v", format: { number } }).table).toContain("100 to 100");
    }
  });

  it("tells the axis labels of close large values apart", () => {
    const { svg } = renderChart(readCsv("x,y\n1,1234567\n2,1234569\n3,1234571\n"), { version: 1, type: "line", x: "x", y: ["y"] });
    const labels = [...svg.matchAll(/<text[^>]*text-anchor="end"[^>]*>([^<]+)<\/text>/g)].map((match) => match[1]!);
    expect(labels).toContain("1,234,568");
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe("the name of the folded rest", () => {
  it("is Other, or the first plain name the data doesn't use", () => {
    expect(nameOfFoldedRest(["North", "Others"])).toBe("Other");
    expect(nameOfFoldedRest(["North", " oTHER "])).toBe("All others");
    expect(nameOfFoldedRest(["Other", "ALL OTHERS", "all others 2"])).toBe("All others 3");
  });
});

describe("histogram bins", () => {
  // Every value sits in a bin whose edges hold it, and the bin counts add up.
  function expectEveryValueInItsBin(values: number[], wanted: number): void {
    const bins = histogramBins(values, wanted);
    expect(bins.counts.length).toBeLessThanOrEqual(200);
    const counts = bins.counts.map(() => 0);
    for (const value of values) {
      const i = bins.indexOf(value);
      const tolerance = bins.step * 1e-9;
      expect(bins.start + i * bins.step).toBeLessThanOrEqual(value + tolerance);
      expect(bins.start + (i + 1) * bins.step).toBeGreaterThanOrEqual(value - tolerance);
      counts[i]!++;
    }
    expect(counts).toEqual(bins.counts);
  }

  it("keeps values that differ only in the last digits inside their bin", () => {
    expectEveryValueInItsBin([999999.9999999834, 999999.9999999835], 1);
    expectEveryValueInItsBin([999999.9999999729, 999999.9999999728], 1);
    expectEveryValueInItsBin([-999999.9999999834, -999999.9999999835], 1);
    expectEveryValueInItsBin([1e6, 1e6 + 1.1641532182693481e-10, 1e6 + 2.3283064365386963e-10], 7);
  });

  // The float `steps` places above a positive number.
  function floatsAbove(value: number, steps: number): number {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, value);
    view.setBigUint64(0, view.getBigUint64(0) + BigInt(steps));
    return view.getFloat64(0);
  }

  // Every bin is wider than a float step: its edges differ, so no label reads "x to x".
  function expectDistinctEdges(values: number[], wanted: number): void {
    expectEveryValueInItsBin(values, wanted);
    const bins = histogramBins(values, wanted);
    for (let i = 0; i < bins.counts.length; i++) {
      expect(bins.start + i * bins.step).toBeLessThan(bins.start + (i + 1) * bins.step);
    }
  }

  it("makes every bin wider than a float step when the values span a few dozen float steps", () => {
    for (const base of [2 ** 20, 1e15, 123456.789]) {
      for (const steps of [65, 70, 130, 1000]) {
        for (const wanted of [1, 7, 50, 200]) {
          const top = floatsAbove(base, steps);
          expectDistinctEdges([base, top], wanted);
          expectDistinctEdges([-top, -base], wanted);
          expectDistinctEdges([base, floatsAbove(base, steps >> 1), top], wanted);
        }
      }
    }
  });

  it("makes every bin wider than a float step for values close together, at any size", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 1e15, noNaN: true }),
        fc.integer({ min: 0, max: 2000 }),
        fc.integer({ min: 1, max: 200 }),
        fc.boolean(),
        (base, steps, wanted, isNegative) => {
          const top = floatsAbove(base, steps);
          expectDistinctEdges(isNegative ? [-top, -base] : [base, top], wanted);
        },
      ),
      { numRuns: propertyRuns() },
    );
  });

  it("never starts the first bin above the smallest value", () => {
    // 10 - 0.9e-9 rounds up to 10 on a grid of 1, which is above the smallest value.
    const min = 10 - 0.9e-9;
    const bins = histogramBins([min, 11.5, 12], 2);
    expect(bins.start).toBeLessThanOrEqual(min);
    expect(bins.step).toBe(1);
    expect(bins.indexOf(min)).toBe(0);
    expectEveryValueInItsBin([min, 11.5, 12], 2);
  });

  it("stays within 200 bins when the first edge moves down to the smallest value", () => {
    // Counted from the grid edge 10 these need exactly 200 bins of 1; counted from the smallest value, 201.
    const values = [10 - 0.9e-9, 100, 210 - 1.5e-9];
    const bins = histogramBins(values, 200);
    expect(bins.counts.length).toBeLessThanOrEqual(200);
    expect(bins.start).toBeLessThanOrEqual(values[0]!);
    expectEveryValueInItsBin(values, 200);
  });

  it("uses all 200 bins when the data needs them", () => {
    const bins = histogramBins([0, 199], 200);
    expect(bins.counts.length).toBe(200);
    expect(bins.step).toBe(1);
    expectEveryValueInItsBin([0, 100, 199], 200);
  });

  it("puts equal values in one bin", () => {
    expect(histogramBins([5, 5, 5], 10).counts).toEqual([3]);
    expect(histogramBins([999999.9999999834, 999999.9999999834], 10).counts).toEqual([2]);
  });

  it("puts every value in a bin whose range holds it, in at most 200 bins", () => {
    fc.assert(
      fc.property(
        fc.array(fc.double({ min: -1e6, max: 1e6, noNaN: true }), { minLength: 1, maxLength: 300 }),
        fc.integer({ min: 1, max: 200 }),
        (values, wanted) => {
          expectEveryValueInItsBin(values, wanted);
        },
      ),
      { numRuns: propertyRuns() },
    );
  });

  it("refuses a range too large for a number with ChartError, for any values inside it", () => {
    fc.assert(
      fc.property(fc.array(fc.double({ min: -1e308, max: 1e308, noNaN: true }), { maxLength: 20 }), (middle) => {
        expect(() => histogramBins([-1e308, ...middle, 1e308], 10)).toThrow(ChartError);
      }),
      { numRuns: propertyRuns() },
    );
    expect(histogramBins([-8e307, 8e307], 200).counts.length).toBeLessThanOrEqual(200);
  });

  it("bins a span near the largest number, or refuses it with ChartError, for any bin count", () => {
    expect(() => histogramBins([-1.7e308, 0], 1)).toThrow(ChartError);
    expect(() => histogramBins([0, 1.7e308], 1)).toThrow(ChartError);
    fc.assert(
      fc.property(
        fc.array(fc.double({ min: -1.7e308, max: 1.7e308, noNaN: true }), { minLength: 1, maxLength: 20 }),
        fc.integer({ min: 1, max: 200 }),
        (values, wanted) => {
          try {
            expect(histogramBins(values, wanted).counts.length).toBeLessThanOrEqual(200);
          } catch (error) {
            expect(error).toBeInstanceOf(ChartError);
          }
        },
      ),
      { numRuns: propertyRuns() },
    );
  });
});

describe("theme contrast", () => {
  const luminance = (hex: string) => {
    const channel = (offset: number) => {
      const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  };
  const contrast = (a: string, b: string) => {
    const [high, low] = [luminance(a), luminance(b)].sort((p, q) => q - p);
    return (high! + 0.05) / (low! + 0.05);
  };

  for (const theme of [LIGHT_THEME, DARK_THEME]) {
    const name = theme === LIGHT_THEME ? "light" : "dark";
    it(`labels every fill with at least 4.5:1 contrast (${name})`, () => {
      for (const fill of [...theme.series, theme.muted, ...theme.sequential, ...theme.ordinal]) {
        expect(contrast(inkOn(fill), fill), fill).toBeGreaterThanOrEqual(4.5);
      }
    });

    it(`draws series, muted and ordinal marks at 3:1 or more against the surface (${name})`, () => {
      for (const fill of [...theme.series, theme.muted, ...theme.ordinal]) {
        expect(contrast(fill, theme.surface), fill).toBeGreaterThanOrEqual(3);
      }
    });
  }
});

describe("number and date text", () => {
  it("groups thousands and trims zeros", () => {
    expect(plainNumber(1234567.891)).toBe("1,234,568");
    expect(plainNumber(12.5)).toBe("12.5");
    expect(plainNumber(0.000123)).toBe("0.00012");
    expect(plainNumber(-0.0001, 2)).toBe("0");
    expect(compactNumber(12_900)).toBe("12.9K");
    expect(compactNumber(4_200_000)).toBe("4.2M");
    expect(formatNumber(-1500, { type: "currency", unit: "€" })).toBe("-€1,500");
    expect(formatNumber(12, { type: "percent" })).toBe("12%");
    expect(formatNumber(2024, { type: "number", isYearLike: true })).toBe("2024");
    expect(formatNumber(0.5, { type: "number" }, { style: "percent", decimals: 1 })).toBe("0.5%");
  });

  it("writes UTC dates", () => {
    const time = Date.UTC(2024, 2, 5, 14, 7);
    expect(formatDate(time)).toBe("2024-03-05 14:07");
    expect(formatDate(Date.UTC(2024, 2, 5))).toBe("2024-03-05");
    expect(formatDate(time, "MMM D")).toBe("Mar 5");
    expect(formatDate(time, "D MMM YYYY")).toBe("5 Mar 2024");
  });
});

describe("downsampling", () => {
  it("keeps the ends, the count asked for, and the peaks", () => {
    const points = Array.from({ length: 10_000 }, (_, i) => ({ x: i, y: i === 4_321 ? 1_000 : i === 7_777 ? -1_000 : Math.sin(i / 50) }));
    const kept = largestTriangleThreeBuckets(points, 200);
    expect(kept).toHaveLength(200);
    expect(kept[0]).toBe(points[0]);
    expect(kept.at(-1)).toBe(points.at(-1));
    expect(kept).toContain(points[4_321]);
    expect(kept).toContain(points[7_777]);
    expect(kept.every((point, i) => i === 0 || point.x > kept[i - 1]!.x)).toBe(true);
  });
});

describe("SVG text", () => {
  it("escapes markup and replaces characters XML cannot hold", () => {
    expect(escapeText(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(escapeText("\u0000😀\udc00")).toBe("�😀�");
    expect(num(-0.001)).toBe("0");
    expect(num(Number.NaN)).toBe("0");
    expect(num(1e25)).toBe("1000000000");
    expect(num(12.345)).toBe("12.35");
  });

  it("cuts text to fit with an ellipsis", () => {
    expect(fitText("Short", 100, 11)).toBe("Short");
    expect(fitText("A rather long category name", 60, 11)).toMatch(/…$/);
    expect(fitText("x".repeat(100_000), 50, 11).length).toBeLessThan(20);
  });
});

describe("runtime", () => {
  it("imports nothing from Node or the DOM, so it runs in workers and browsers", () => {
    const dir = join(import.meta.dirname, "..", "src");
    const files = readdirSync(dir, { recursive: true }).filter((name): name is string => typeof name === "string" && name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const source = readFileSync(join(dir, file), "utf8").replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
      for (const [, specifier] of source.matchAll(/from\s+"([^"]+)"/g)) expect(specifier, `${file} imports ${specifier}`).toMatch(/^(\.{1,2}\/|@molat\/engine$)/);
      expect(source, file).not.toMatch(/\b(Buffer|process|require|document|window|globalThis|Intl)\b/);
    }
  });
});

describe("the page theme", () => {
  it("pairs each light colour with the dark one, for light-dark() to choose from", () => {
    expect(PAGE_THEME.surface).toBe(`light-dark(${LIGHT_THEME.surface}, ${DARK_THEME.surface})`);
    expect(PAGE_THEME.series[3]).toBe(`light-dark(${LIGHT_THEME.series[3]}, ${DARK_THEME.series[3]})`);
    for (const list of ["series", "sequential", "ordinal"] as const) expect(PAGE_THEME[list]).toHaveLength(LIGHT_THEME[list].length);
  });

  it("labels each fill with the ink that suits it in each scheme", () => {
    PAGE_THEME.sequential.forEach((fill, i) => {
      const [light, dark] = [inkOn(LIGHT_THEME.sequential[i]!), inkOn(DARK_THEME.sequential[i]!)];
      expect(inkOn(fill)).toBe(light === dark ? light : `light-dark(${light}, ${dark})`);
    });
    expect(inkOn("#ffffff")).toBe("#0b0b0b");
  });
});
