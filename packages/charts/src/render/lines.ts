// Line and area charts (areas optionally stacked) and sparklines. Long series are thinned with
// Largest-Triangle-Three-Buckets to about two points per pixel, so 100k rows draw quickly.

import { largestTriangleThreeBuckets } from "../downsample.ts";
import { ChartError } from "../error.ts";
import { type GroupedData, groupRows, columnsByName } from "../prepare.ts";
import type { ChartSpec } from "../spec.ts";
import { el, fitText, isolate, num, textEl, textWidth, tooltip } from "../svg.ts";
import type { Table } from "../table.ts";
import { AXIS_SIZE, axisTitles, bandLabels, dot, horizontalGrid, linePath, scaleFor, strokePath, valueTicks, verticalGrid } from "./axes.ts";
import { groupedSummary, groupedTable, omittedNote, tooLargeNote } from "./bars.ts";
import { type Box, type ChartContext, type ChartPlan, emptyPlot, type HoverLine, type LegendItem, MAX_HOVER_ITEMS, TABULAR } from "./frame.ts";

const LABEL_SIZE = 11;
const MAX_CATEGORY_POINTS = 1_000;

type Position = { x: number; y: number } | null;

function lineData(table: Table, spec: ChartSpec, singleValue = false): GroupedData {
  const x = spec.x === undefined ? undefined : columnsByName(table).get(spec.x);
  const isCategoryX = x?.type === "category";
  // A line over numbers or dates always runs left to right, so only labels can be sorted.
  const ordered = isCategoryX ? spec : { ...spec, sort: undefined };
  return groupRows(table, ordered, { maxSeries: 8, maxCategories: isCategoryX ? MAX_CATEGORY_POINTS : Number.POSITIVE_INFINITY, singleValue });
}

/** The last value in each series, for end dots and end labels. */
function lastIndex(values: readonly (number | null)[]): number {
  for (let i = values.length - 1; i >= 0; i--) if (values[i] != null) return i;
  return -1;
}

/**
 * Which points to keep so a series of `length` points draws with about `budget`: every point when
 * it fits, else Largest-Triangle-Three-Buckets over each unbroken run of values.
 */
function thinned(points: readonly Position[], budget: number): Position[] {
  if (points.length <= budget) return points.slice();
  const runs: { x: number; y: number }[][] = [];
  let run: { x: number; y: number }[] = [];
  for (const point of points) {
    if (point) run.push(point);
    else if (run.length > 0) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length > 0) runs.push(run);
  const result: Position[] = [];
  for (const each of runs) {
    if (result.length > 0) result.push(null);
    const share = Math.max(3, Math.round((each.length / points.length) * budget));
    result.push(...largestTriangleThreeBuckets(each, share));
  }
  return result;
}

/** Line and area charts. */
export function linePlan(table: Table, spec: ChartSpec, context: ChartContext, isArea: boolean): ChartPlan {
  if (isArea && spec.axes?.y?.scale === "log") throw new ChartError("invalid_spec", "Area charts start at zero, so they need a linear scale.");
  const data = lineData(table, spec);
  const stack = isArea && data.series.length > 1 ? (spec.stack ?? "none") : "none";
  const count = data.series.length;

  // Name lines at their ends instead of a legend when 2 to 4 end well apart.
  let directLabels = false;
  if (!isArea && count >= 2 && count <= 4 && (spec.legend === undefined || spec.legend === "auto")) {
    const ends = data.series.map((series) => series.values[lastIndex(series.values)] ?? null);
    if (ends.every((end) => end != null)) {
      const all = data.series.flatMap((series) => series.values.filter((value): value is number => value != null));
      let low = Infinity;
      let high = -Infinity;
      for (const value of all) {
        if (value < low) low = value;
        if (value > high) high = value;
      }
      const sorted = (ends as number[]).slice().sort((a, b) => a - b);
      const pixelsPerUnit = (context.height * 0.55) / (high - low || 1);
      directLabels = sorted.every((value, i) => i === 0 || (value - sorted[i - 1]!) * pixelsPerUnit >= 16);
    }
  }
  const legend: LegendItem[] =
    count > 1 && !directLabels ? data.series.map((series) => ({ name: series.name, color: context.colorOf(series, count), shape: isArea ? "square" : "line" })) : [];
  const chartName = isArea ? (stack === "none" ? "Area chart" : stack === "percent" ? "100% stacked area chart" : "Stacked area chart") : "Line chart";
  return {
    legend,
    legendDefault: "top",
    summary: lineSummary(chartName, data, context),
    table: groupedTable(data, context),
    notes: omittedNote(data),
    draw: (box) => (data.categories.length === 0 ? emptyPlot(box, context.theme) : drawLines(box, data, context, isArea, stack, directLabels)),
  };
}

function lineSummary(chartName: string, data: GroupedData, context: ChartContext): string {
  const summary = groupedSummary(chartName, data, context);
  if (data.xKind.type === "category" || data.categories.length < 2) return summary;
  const first = context.formatX(data.categories[0]!.value, data.xKind);
  const last = context.formatX(data.categories[data.categories.length - 1]!.value, data.xKind);
  return `${summary} ${isolate(data.x.name)} runs from ${isolate(first)} to ${isolate(last)}.`;
}

function drawLines(box: Box, data: GroupedData, context: ChartContext, isArea: boolean, stack: NonNullable<ChartSpec["stack"]>, directLabels: boolean): string {
  const { spec, theme } = context;
  const count = data.series.length;
  const xTitle = spec.axes?.x?.title;
  const yTitle = spec.axes?.y?.title;
  const showValues = spec.labels === true;

  // Stacked tops (and bottoms) per series.
  const tops: (number | null)[][] = [];
  const bottoms: number[][] = [];
  // The stack's total height at each x, for choosing the x positions all bands share.
  let stackHeight: Float64Array | null = null;
  if (stack === "none") {
    for (const series of data.series) tops.push(series.values.slice());
  } else {
    // As for stacked bars: positive values stack up from zero, negative values down, and in a 100%
    // stack each value is its signed share of the total size at that x.
    const up = new Float64Array(data.categories.length);
    const down = new Float64Array(data.categories.length);
    const totals = data.categories.map((_, c) => data.series.reduce((sum, series) => sum + Math.abs(series.values[c] ?? 0), 0));
    for (const series of data.series) {
      const bottom = new Array<number>(data.categories.length);
      const top = new Array<number>(data.categories.length);
      series.values.forEach((value, c) => {
        const share = stack === "percent" ? (totals[c] === 0 ? 0 : ((value ?? 0) / totals[c]!) * 100) : (value ?? 0);
        const running = share < 0 ? down : up;
        bottom[c] = running[c]!;
        running[c]! += share;
        top[c] = running[c]!;
      });
      bottoms.push(bottom);
      tops.push(top);
    }
    stackHeight = up.map((high, c) => high - down[c]!);
  }
  let low = Infinity;
  let high = -Infinity;
  for (const values of tops) for (const value of values) if (value != null) {
    if (value < low) low = value;
    if (value > high) high = value;
  }
  const valueKind = stack === "percent" ? { type: "percent" as const } : data.valueKind;
  const isLog = !isArea && spec.axes?.y?.scale === "log";
  const yTicks = valueTicks(low, high, box.height - 40, valueKind, context, { zero: isArea || spec.axes?.y?.zero === true, log: isLog });

  const endTexts = data.series.map((series) => {
    const last = lastIndex(series.values);
    const parts: string[] = [];
    if (directLabels) parts.push(fitText(series.name, 120, LABEL_SIZE));
    if (showValues && last >= 0) parts.push(context.formatValue(series.values[last]!, data.valueKind, { compact: true }));
    return parts.join(" ");
  });
  const rightRoom = Math.max(12, ...endTexts.map((text) => (text ? textWidth(text, LABEL_SIZE) + 14 : 0)));
  const plot: Box = { x: box.x + yTicks.labelWidth + 8 + (yTitle ? 18 : 0), y: box.y + 8, width: 0, height: 0 };
  plot.width = Math.max(20, box.x + box.width - plot.x - rightRoom);
  plot.height = box.y + box.height - 22 - (xTitle ? 18 : 0) - plot.y;
  const yScale = scaleFor(yTicks, plot.y + plot.height, plot.y);
  const parts: string[] = [horizontalGrid(yTicks, yScale, plot, context)];

  // x positions: a continuous scale for numbers and dates, evenly spaced points for categories.
  let xOf: (c: number) => number;
  if (data.xKind.type === "category") {
    const band = plot.width / data.categories.length;
    xOf = (c) => plot.x + band * (c + 0.5);
    const centers = data.categories.map((_, c) => xOf(c));
    parts.push(bandLabels(data.categories.map((category) => String(category.value)), centers, band, plot.y + plot.height + 16, context));
  } else {
    const xs = data.categories.map((category) => category.value as number);
    const xTicks = valueTicks(xs[0]!, xs[xs.length - 1]!, plot.width, data.xKind, context, {
      spacing: 90,
      log: spec.axes?.x?.scale === "log",
      wholeNumbers: data.xKind.isYearLike === true,
    });
    // Keep the axis to the data's own range rather than the rounded tick range.
    const ticks = { ...xTicks, ticks: { ...xTicks.ticks, min: xs[0]!, max: xs[xs.length - 1]! } };
    if (ticks.ticks.min === ticks.ticks.max) ticks.ticks = xTicks.ticks;
    const keep = ticks.ticks.values.map((value) => value >= ticks.ticks.min && value <= ticks.ticks.max);
    ticks.ticks = { ...ticks.ticks, values: ticks.ticks.values.filter((_, i) => keep[i]) };
    ticks.labels = ticks.labels.filter((_, i) => keep[i]);
    const xScale = scaleFor(ticks, plot.x, plot.x + plot.width);
    xOf = (c) => xScale.map(xs[c]!);
    parts.push(verticalGrid(ticks, xScale, plot, context, false));
  }

  // What a tooltip says at each x, from the prepared values (every nth x when there are very many).
  context.hover.plot = plot;
  const stride = Math.max(1, Math.ceil(data.categories.length / MAX_HOVER_ITEMS));
  for (let c = 0; c < data.categories.length; c += stride) {
    const lines: (HoverLine & { y: number })[] = [];
    data.series.forEach((series, s) => {
      const value = series.values[c];
      const top = tops[s]![c];
      if (value == null || top == null || (isLog && value <= 0)) return;
      lines.push({ text: `${series.name}: ${context.formatValue(value, data.valueKind)}`, color: context.colorOf(series, count), y: yScale.map(top) });
    });
    if (lines.length > 0) context.hover.columns.push({ x: xOf(c), heading: context.formatX(data.categories[c]!.value, data.xKind), lines });
  }

  const budget = Math.max(50, Math.round(plot.width * 2));
  const base = yScale.map(Math.max(yTicks.ticks.min, Math.min(0, yTicks.ticks.max)));
  const marks: string[] = [];
  const endMarks: string[] = [];
  const ends: { y: number; x: number; text: string }[] = [];
  // Stacked bands share one set of x positions, picked from the stack's outline, so neighbouring
  // bands meet exactly and each x is thinned once rather than per band.
  let shared: number[] | null = null;
  if (stackHeight && data.categories.length > budget) {
    const outline = data.categories.map((_, c) => ({ x: xOf(c), y: yScale.map(stackHeight![c]!), index: c }));
    shared = largestTriangleThreeBuckets(outline, budget).map((point) => point.index);
  }
  data.series.forEach((series, s) => {
    const color = context.colorOf(series, count);
    const top = tops[s]!;
    let points: Position[];
    if (shared) {
      points = shared.map((c) => ({ x: xOf(c), y: yScale.map(top[c]!) }));
    } else {
      const raw = top.map((value, c) => (value == null || (isLog && value <= 0) ? null : { x: xOf(c), y: yScale.map(value) }));
      // Series split from one column are measured at their own x values: join their points across
      // x values only other series have, and keep a gap where the series' own value is missing.
      const hasRowAt = data.xKind.type !== "category" ? series.hasRowAt : undefined;
      points = thinned(hasRowAt ? raw.filter((point, c) => point !== null || hasRowAt[c] === 1) : raw, budget);
    }
    if (isArea) {
      const bottom = bottoms[s];
      const lower = !bottom ? null : (shared ?? bottom.map((_, c) => c)).map((c) => ({ x: xOf(c), y: yScale.map(bottom[c]!) }));
      marks.push(areaPath(points, lower, base, color));
    }
    marks.push(el("g", {}, strokePath(linePath(points), color), tooltip(series.name)));
    // Stacked tops are never missing, so the end is the series' own last value.
    const last = lastIndex(series.values);
    if (last >= 0) {
      const x = xOf(last);
      const y = yScale.map(top[last]!);
      endMarks.push(dot(x, y, 4, color, context, `${series.name}, ${context.formatX(data.categories[last]!.value, data.xKind)}: ${context.formatValue(series.values[last]!, data.valueKind)}`));
      if (endTexts[s]) ends.push({ x, y, text: endTexts[s]! });
    }
  });
  parts.push(el("g", {}, ...marks), el("g", {}, ...endMarks));
  if (ends.length > 0) {
    parts.push(
      el("g", { "aria-hidden": "true" }, ...ends.map((end) => textEl(end.text, { x: end.x + 8, y: end.y + 4, "font-size": LABEL_SIZE, fill: theme.textPrimary, style: TABULAR }))),
    );
  }
  parts.push(axisTitles(plot, box, context, xTitle, yTitle));
  return parts.join("");
}

/** The area under a line, down to `base` or to the series below it; a 10% wash of the series colour. */
function areaPath(top: readonly Position[], lower: readonly Position[] | null, base: number, color: string): string {
  let d = "";
  let run: { x: number; y: number }[] = [];
  const close = () => {
    if (run.length === 0) return;
    d += `M${num(run[0]!.x)} ${num(base)}`;
    for (const point of run) d += `L${num(point.x)} ${num(point.y)}`;
    d += `L${num(run[run.length - 1]!.x)} ${num(base)}Z`;
    run = [];
  };
  if (lower) {
    const upper = top.filter((point): point is { x: number; y: number } => point !== null);
    const bottom = lower.filter((point): point is { x: number; y: number } => point !== null);
    if (upper.length === 0) return "";
    d = `M${upper.map((point) => `${num(point.x)} ${num(point.y)}`).join("L")}L${bottom.reverse().map((point) => `${num(point.x)} ${num(point.y)}`).join("L")}Z`;
  } else {
    for (const point of top) {
      if (point) run.push(point);
      else close();
    }
    close();
  }
  return d ? el("path", { d, fill: color, "fill-opacity": 0.1, stroke: "none" }) : "";
}

/** A small line without axes, for inline use and stat tiles. */
export function sparklinePlan(table: Table, spec: ChartSpec, context: ChartContext): ChartPlan {
  const data = lineData(table, spec, true);
  const series = data.series[0];
  return {
    legend: [],
    legendDefault: "none",
    summary: lineSummary("Sparkline", data, context),
    table: groupedTable(data, context),
    notes: tooLargeNote(data),
    padding: 2,
    showsTitle: false,
    draw(box) {
      if (!series || data.categories.length === 0) return emptyPlot(box, context.theme);
      const last = lastIndex(series.values);
      const label = spec.labels === true && last >= 0 ? context.formatValue(series.values[last]!, data.valueKind, { compact: true }) : "";
      return sparkline(series.values, { ...box, width: box.width - (label ? textWidth(label, AXIS_SIZE) + 10 : 0) }, context.colorOf(series, 1), context, label);
    },
  };
}

/** The line itself: values spread evenly across the box, the last one marked with a dot. */
export function sparkline(values: readonly (number | null)[], box: Box, color: string, context: ChartContext, label = ""): string {
  let low = Infinity;
  let high = -Infinity;
  for (const value of values) if (value != null) {
    if (value < low) low = value;
    if (value > high) high = value;
  }
  if (low === Infinity) return "";
  const inset = 5;
  const span = high - low || 1;
  const step = values.length > 1 ? (box.width - inset * 2) / (values.length - 1) : 0;
  const position = (value: number, i: number) => ({ x: box.x + inset + step * i, y: box.y + box.height - inset - ((value - low) / span) * (box.height - inset * 2) });
  const points = thinned(values.map((value, i) => (value == null ? null : position(value, i))), Math.max(50, Math.round(box.width * 2)));
  const last = lastIndex(values);
  const end = position(values[last]!, last);
  const parts = [strokePath(linePath(points), color), dot(end.x, end.y, 4, color, context)];
  if (label) parts.push(textEl(label, { x: end.x + 10, y: end.y + 4, "font-size": AXIS_SIZE, fill: context.theme.textPrimary, style: TABULAR }));
  return parts.join("");
}
