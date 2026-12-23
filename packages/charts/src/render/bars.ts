// Column and bar charts (grouped, stacked, 100%), combo columns with lines, and histograms.

import { ChartError } from "../error.ts";
import { distinctLabels, TOO_LARGE, type ValueKind } from "../format.ts";
import { columnsByName, type GroupedData, groupRows, kindOf, requireNumeric, selectRows } from "../prepare.ts";
import { isFloatNoise, linearTicks, nextNiceStep, niceStep } from "../scale.ts";
import type { ChartSpec } from "../spec.ts";
import { el, fitText, isolate, textEl, textWidth, tooltip } from "../svg.ts";
import type { Table } from "../table.ts";
import {
  AXIS_SIZE,
  axisTitles,
  bandLabels,
  barPath,
  dot,
  horizontalGrid,
  linePath,
  scaleFor,
  strokePath,
  type ValueTicks,
  valueTicks,
  verticalGrid,
} from "./axes.ts";
import { addHoverMark, addHoverMarks, type Box, type ChartContext, type ChartPlan, emptyPlot, type HoverMark, type LegendItem, MAX_TABLE_ROWS, TABULAR, type TableView } from "./frame.ts";

const MAX_BAR = 24;
const GAP = 2;
const LABEL_SIZE = 11;
const MAX_COMBO_SERIES = 8;

/** Rows of the grouped values: one per category, one column per series. */
export function groupedTable(data: GroupedData, context: ChartContext): TableView {
  return {
    columns: [data.x.name, ...data.series.map((series) => series.name)],
    numeric: [data.xKind.type !== "category", ...data.series.map(() => true)],
    rows: data.categories.slice(0, MAX_TABLE_ROWS).map((category, c) => [
      context.formatX(category.value, data.xKind),
      ...data.series.map((series) => (series.tooLargeAt?.[c] ? TOO_LARGE : series.values[c] == null ? "" : context.formatValue(series.values[c]!, data.valueKind))),
    ]),
    totalRows: data.categories.length,
  };
}

/** One or two sentences: what is plotted, over what, and the extremes of a single series. */
export function groupedSummary(chartName: string, data: GroupedData, context: ChartContext): string {
  const parts = [`${chartName} of ${isolate(data.valueName)} by ${isolate(data.x.name)}, ${data.categories.length} ${data.categories.length === 1 ? "point" : "points"}`];
  if (data.series.length > 1) parts.push(`${data.series.length} series: ${data.series.map((series) => isolate(series.name)).slice(0, 8).join(", ")}`);
  else if (data.series[0]) {
    const values = data.series[0].values;
    let high = -1;
    let low = -1;
    values.forEach((value, i) => {
      if (value == null) return;
      if (high === -1 || value > values[high]!) high = i;
      if (low === -1 || value < values[low]!) low = i;
    });
    if (high !== -1 && high !== low) {
      const label = (i: number) => `${isolate(context.formatX(data.categories[i]!.value, data.xKind))} at ${context.formatValue(values[i]!, data.valueKind)}`;
      parts.push(`Highest: ${label(high)}. Lowest: ${label(low)}`);
    }
  }
  return `${parts.join(". ")}.`;
}

export function omittedNote(data: GroupedData): string[] {
  const notes: string[] = [];
  if (data.omittedCategories > 0) {
    const total = data.categories.length + data.omittedCategories;
    notes.push(`Showing ${data.categories.length} of ${total} ${data.x.name} values; the table lists the rest.`);
  }
  notes.push(...tooLargeNote(data));
  return notes;
}

/** A note for values too large for a number, which the chart leaves out. */
export function tooLargeNote(data: GroupedData): string[] {
  return data.tooLarge > 0 ? [`${data.tooLarge} ${data.tooLarge === 1 ? "value" : "values"} too large to draw left out.`] : [];
}

/**
 * The stacked extent of each series in each category: [from, to] along the value axis. Positive
 * values stack up from zero and negative values down. In a 100% stack each segment is its signed
 * share of the category's total size (the sum of absolute values), so the bar spans 100%.
 */
function stackedExtents(data: GroupedData, stack: ChartSpec["stack"]): { from: number; to: number; value: number | null }[][] {
  return data.series.map((_, s) =>
    data.categories.map((_, c) => {
      const value = data.series[s]!.values[c] ?? null;
      if (stack === "none" || stack === undefined) return { from: 0, to: value ?? 0, value };
      let total = 0;
      if (stack === "percent") for (const series of data.series) total += Math.abs(series.values[c] ?? 0);
      let below = 0;
      let above = 0;
      for (let earlier = 0; earlier < s; earlier++) {
        const v = data.series[earlier]!.values[c] ?? 0;
        const share = stack === "percent" ? (total === 0 ? 0 : (v / total) * 100) : v;
        if (share >= 0) above += share;
        else below += share;
      }
      const raw = value ?? 0;
      const share = stack === "percent" ? (total === 0 ? 0 : (raw / total) * 100) : raw;
      return share >= 0 ? { from: above, to: above + share, value } : { from: below, to: below + share, value };
    }),
  );
}

function domainOf(extents: { from: number; to: number }[][]): [number, number] {
  let min = 0;
  let max = 0;
  for (const series of extents) for (const { from, to } of series) {
    min = Math.min(min, from, to);
    max = Math.max(max, from, to);
  }
  return [min, max];
}

function requireLinearValues(spec: ChartSpec, chart: string): void {
  if (spec.axes?.y?.scale === "log") throw new ChartError("invalid_spec", `${chart} charts start at zero, so they need a linear scale.`);
}

/** Column (vertical) and bar (horizontal) charts. */
export function barPlan(table: Table, spec: ChartSpec, context: ChartContext, vertical: boolean): ChartPlan {
  requireLinearValues(spec, vertical ? "Column" : "Bar");
  const maxCategories = vertical ? Math.max(10, Math.floor((context.width - 80) / 8)) : Math.max(10, Math.floor((context.height - 80) / 10));
  const data = groupRows(table, spec, { maxSeries: 8, maxCategories });
  const stack = data.series.length > 1 ? (spec.stack ?? "none") : "none";
  const valueKind: ValueKind = stack === "percent" ? { type: "percent" } : data.valueKind;
  const legend: LegendItem[] = data.series.length > 1 ? data.series.map((series) => ({ name: series.name, color: context.colorOf(series, data.series.length), shape: "square" })) : [];
  const name = vertical ? "Column chart" : "Bar chart";
  return {
    legend,
    legendDefault: "top",
    summary: groupedSummary(stack === "none" ? name : `${stack === "percent" ? "100% stacked" : "Stacked"} ${name.toLowerCase()}`, data, context),
    table: groupedTable(data, context),
    notes: omittedNote(data),
    draw: (box) => (data.categories.length === 0 ? emptyPlot(box, context.theme) : drawBars(box, data, stack, valueKind, context, vertical)),
  };
}

function drawBars(box: Box, data: GroupedData, stack: NonNullable<ChartSpec["stack"]>, valueKind: ValueKind, context: ChartContext, vertical: boolean): string {
  const { spec, theme } = context;
  const extents = stackedExtents(data, stack);
  const [min, max] = domainOf(extents);
  const xTitle = spec.axes?.x?.title;
  const yTitle = spec.axes?.y?.title;
  const showLabels = spec.labels === true;
  const categoryLabels = data.categories.map((category) => context.formatX(category.value, data.xKind));
  const parts: string[] = [];
  let ticks: ValueTicks;
  const plot: Box = { ...box };

  if (vertical) {
    ticks = valueTicks(min, max, box.height - 40, valueKind, context, { zero: true });
    plot.x = box.x + ticks.labelWidth + 8 + (yTitle ? 18 : 0);
    plot.y = box.y + (showLabels ? 16 : 6);
    plot.width = box.x + box.width - plot.x;
    plot.height = box.y + box.height - 22 - (xTitle ? 18 : 0) - plot.y;
  } else {
    const labelRoom = Math.min(box.width * 0.3, Math.max(...categoryLabels.map((label) => textWidth(label, AXIS_SIZE))) + 4);
    ticks = valueTicks(min, max, box.width - labelRoom - 40, valueKind, context, { zero: true, spacing: 80 });
    plot.x = box.x + labelRoom + 8 + (xTitle ? 18 : 0);
    plot.y = box.y + 4;
    plot.width = box.x + box.width - plot.x - (showLabels ? 48 : 8);
    plot.height = box.y + box.height - 22 - (yTitle ? 18 : 0) - plot.y;
  }
  const scale = vertical ? scaleFor(ticks, plot.y + plot.height, plot.y) : scaleFor(ticks, plot.x, plot.x + plot.width);
  const zero = scale.map(Math.max(ticks.ticks.min, Math.min(0, ticks.ticks.max)));
  parts.push(vertical ? horizontalGrid(ticks, scale, plot, context) : verticalGrid(ticks, scale, plot, context));

  const count = data.categories.length;
  const band = (vertical ? plot.width : plot.height) / count;
  const seriesCount = data.series.length;
  const isGrouped = stack === "none" && seriesCount > 1;
  const thickness = isGrouped ? Math.max(1, Math.min(MAX_BAR, (band * 0.8 - GAP * (seriesCount - 1)) / seriesCount)) : Math.max(1, Math.min(MAX_BAR, band * 0.7));
  const centers = data.categories.map((_, c) => (vertical ? plot.x : plot.y) + band * (c + 0.5));

  // Which series ends each stack, so only the outer segment gets rounded corners.
  const outermost = data.categories.map((_, c) => {
    let top = -1;
    let bottom = -1;
    extents.forEach((series, s) => {
      const { from, to } = series[c]!;
      if (to === from) return;
      if (to > from) top = s;
      else bottom = s;
    });
    return { top, bottom };
  });

  const marks: string[] = [];
  const labels: string[] = [];
  const hoverMarks: { c: number; s: number; mark: HoverMark }[] = [];
  data.series.forEach((series, s) => {
    const color = context.colorOf(series, seriesCount);
    extents[s]!.forEach(({ from, to, value }, c) => {
      if (value == null) return;
      const cross = isGrouped ? centers[c]! - ((seriesCount - 1) * (thickness + GAP)) / 2 + s * (thickness + GAP) : centers[c]!;
      let start = scale.map(from);
      let end = scale.map(to);
      const isOuter = stack === "none" || outermost[c]!.top === s || outermost[c]!.bottom === s;
      // A 2px surface gap between stacked segments: pull in each end that meets another segment.
      if (stack !== "none") {
        const step = Math.sign(end - start);
        if (from !== 0) start += step;
        if (!isOuter) end -= step;
      }
      const d = barPath(vertical, start, end, cross, thickness, isOuter);
      if (!d) return;
      const category = categoryLabels[c]!;
      const share = stack === "percent" ? ` (${context.formatValue(to - from, { type: "percent" })})` : "";
      const text = `${category}${seriesCount > 1 ? `, ${series.name}` : ""}: ${context.formatValue(value, data.valueKind)}${share}`;
      marks.push(el("path", { d, fill: color }, tooltip(text)));
      const valueText = `${context.formatValue(value, data.valueKind)}${share}`;
      const length = Math.abs(end - start);
      hoverMarks.push({
        c,
        s,
        mark: {
          ...(vertical ? { x: cross - thickness / 2, y: Math.min(start, end), width: thickness, height: length } : { x: Math.min(start, end), y: cross - thickness / 2, width: length, height: thickness }),
          heading: category,
          lines: [{ text: seriesCount > 1 ? `${series.name}: ${valueText}` : valueText, color }],
        },
      });
      // A stack's total is labelled once, at the end it points to.
      const total = stack === "stacked" ? stackTotal(data, c) : value;
      const isTotalEnd = stack === "stacked" && s === (total >= 0 ? outermost[c]!.top : outermost[c]!.bottom);
      if (showLabels && (stack === "none" || isTotalEnd)) {
        const shown = total;
        const label = context.formatValue(shown, data.valueKind, { compact: true });
        const tip = end;
        const outward = (stack === "stacked" ? shown : value) >= 0 ? 1 : -1;
        if (vertical) {
          if (textWidth(label, LABEL_SIZE) <= (isGrouped ? thickness + GAP * 2 + 8 : band - 2)) {
            labels.push(textEl(label, { x: cross, y: outward > 0 ? tip - 5 : tip + LABEL_SIZE + 3, "text-anchor": "middle", "font-size": LABEL_SIZE, fill: theme.textPrimary, style: TABULAR }));
          }
        } else {
          labels.push(textEl(label, { x: outward > 0 ? tip + 5 : tip - 5, y: cross + 4, "text-anchor": outward > 0 ? "start" : "end", "font-size": LABEL_SIZE, fill: theme.textPrimary, style: TABULAR }));
        }
      }
    });
  });
  parts.push(el("g", {}, ...marks));
  // Reading order for keyboard users: category by category, series within each.
  hoverMarks.sort((a, b) => a.c - b.c || a.s - b.s);
  addHoverMarks(context, hoverMarks.map(({ mark }) => mark));
  parts.push(el("line", vertical ? { x1: plot.x, x2: plot.x + plot.width, y1: zero, y2: zero, stroke: theme.axis, "stroke-width": 1, "shape-rendering": "crispEdges" } : { x1: zero, x2: zero, y1: plot.y, y2: plot.y + plot.height, stroke: theme.axis, "stroke-width": 1, "shape-rendering": "crispEdges" }));
  if (labels.length > 0) parts.push(el("g", { "aria-hidden": "true" }, ...labels));

  if (vertical) parts.push(bandLabels(categoryLabels, centers, band, plot.y + plot.height + 16, context));
  else parts.push(rowLabels(categoryLabels, centers, band, plot.x - 8, plot.x - box.x - 8 - (xTitle ? 18 : 0), context));
  parts.push(vertical ? axisTitles(plot, box, context, xTitle, yTitle) : axisTitles(plot, box, context, yTitle, xTitle));
  return parts.join("");
}

function stackTotal(data: GroupedData, c: number): number {
  let total = 0;
  for (const series of data.series) total += series.values[c] ?? 0;
  return total;
}

/** Category labels to the left of horizontal bars, right-aligned and cut to the room there is. */
function rowLabels(labels: readonly string[], centers: readonly number[], band: number, right: number, room: number, context: ChartContext): string {
  const every = Math.max(1, Math.ceil(14 / band));
  return el(
    "g",
    { "aria-hidden": "true" },
    ...labels.map((label, i) =>
      i % every === 0 ? textEl(fitText(label, room, AXIS_SIZE), { x: right, y: centers[i]! + 4, "text-anchor": "end", "font-size": AXIS_SIZE, fill: context.theme.textSecondary }) : "",
    ),
  );
}

/**
 * Columns with lines over the same categories. The lines share the columns' axis when their ranges
 * are alike; otherwise they get their own panel below on the same x axis. Two value scales are never
 * drawn on one plot, where their alignment would suggest a relation the data does not have.
 */
export function comboPlan(table: Table, spec: ChartSpec, context: ChartContext): ChartPlan {
  requireLinearValues(spec, "Combo");
  if ((spec.y?.length ?? 0) < 2) throw new ChartError("invalid_spec", "A combo chart needs at least two y columns: columns and a line.");
  if (spec.series !== undefined) throw new ChartError("invalid_spec", "A combo chart takes its series from its y columns, not from spec.series.");
  const lineNames = new Set(spec.lines ?? [spec.y![spec.y!.length - 1]!]);
  for (const name of lineNames) if (!spec.y!.includes(name)) throw new ChartError("invalid_spec", `spec.lines names "${name.slice(0, 80)}", which is not one of the y columns.`);
  if (lineNames.size === spec.y!.length) throw new ChartError("invalid_spec", "A combo chart needs at least one y column drawn as columns.");
  if (spec.y!.length > MAX_COMBO_SERIES) throw new ChartError("invalid_spec", `A combo chart draws at most ${MAX_COMBO_SERIES} y columns; this spec has ${spec.y!.length}.`);
  const data = groupRows(table, spec, { maxSeries: MAX_COMBO_SERIES, maxCategories: Math.max(10, Math.floor((context.width - 80) / 8)) });
  const columnSeries = data.series.filter((series) => !lineNames.has(series.name));
  const lineSeries = data.series.filter((series) => lineNames.has(series.name));
  const extent = (series: typeof data.series) => {
    let low = 0;
    let high = 0;
    for (const s of series) for (const v of s.values) if (v != null) {
      low = Math.min(low, v);
      high = Math.max(high, v);
    }
    return [low, high] as const;
  };
  const columnsRange = extent(columnSeries);
  const linesRange = extent(lineSeries);
  const span = (range: readonly [number, number]) => range[1] - range[0] || 1;
  const ratio = span(linesRange) / span(columnsRange);
  const isSeparate = spec.lineScale === "separate" || ((spec.lineScale ?? "auto") === "auto" && (ratio > 5 || ratio < 0.2));
  const count = data.series.length;
  const legend: LegendItem[] = data.series.map((series) => ({ name: series.name, color: context.colorOf(series, count), shape: lineNames.has(series.name) ? "line" : "square" }));
  const columnKind = data.valueKind;
  const columns = columnsByName(table);
  const lineKind = kindOf(requireNumeric(columns, lineSeries[0]!.name, "line"));

  return {
    legend,
    legendDefault: "top",
    summary: `${groupedSummary("Combo chart", data, context)} ${columnSeries.map((s) => isolate(s.name)).join(", ")} drawn as columns; ${lineSeries.map((s) => isolate(s.name)).join(", ")} as ${lineSeries.length > 1 ? "lines" : "a line"}${isSeparate ? " in a panel below with its own scale" : " on the same scale"}.`,
    table: groupedTable(data, context),
    notes: omittedNote(data),
    draw(box) {
      if (data.categories.length === 0) return emptyPlot(box, context.theme);
      const xTitle = spec.axes?.x?.title;
      const labelsBand = 22 + (xTitle ? 18 : 0);
      const panels: { box: Box; columns: typeof columnSeries; lines: typeof lineSeries; kind: ValueKind; range: readonly [number, number] }[] = [];
      if (isSeparate) {
        const usable = box.height - labelsBand;
        const top = { x: box.x, y: box.y, width: box.width, height: usable * 0.58 };
        const bottom = { x: box.x, y: box.y + usable * 0.58 + 14, width: box.width, height: usable * 0.42 - 14 };
        panels.push({ box: top, columns: columnSeries, lines: [], kind: columnKind, range: columnsRange });
        panels.push({ box: bottom, columns: [], lines: lineSeries, kind: lineKind, range: linesRange });
      } else {
        panels.push({ box: { ...box, height: box.height - labelsBand }, columns: columnSeries, lines: lineSeries, kind: columnKind, range: [Math.min(columnsRange[0], linesRange[0]), Math.max(columnsRange[1], linesRange[1])] });
      }
      const tickSets = panels.map((panel) => valueTicks(panel.range[0], panel.range[1], panel.box.height, panel.kind, context, { zero: true }));
      const left = box.x + Math.max(...tickSets.map((ticks) => ticks.labelWidth)) + 8 + (spec.axes?.y?.title ? 18 : 0);
      const width = box.x + box.width - left;
      const band = width / data.categories.length;
      const centers = data.categories.map((_, c) => left + band * (c + 0.5));
      const parts: string[] = [];
      const labels = data.categories.map((category) => context.formatX(category.value, data.xKind));
      let lastPlot: Box = box;
      const hoverMarks: HoverMark[] = [];
      panels.forEach((panel, p) => {
        const plot: Box = { x: left, y: panel.box.y + 6, width, height: panel.box.height - 6 };
        lastPlot = plot;
        const ticks = tickSets[p]!;
        const scale = scaleFor(ticks, plot.y + plot.height, plot.y);
        parts.push(horizontalGrid(ticks, scale, plot, context));
        const n = panel.columns.length;
        const thickness = Math.max(1, Math.min(MAX_BAR, n > 1 ? (band * 0.8 - GAP * (n - 1)) / n : band * 0.7));
        const zero = scale.map(Math.max(ticks.ticks.min, Math.min(0, ticks.ticks.max)));
        panel.columns.forEach((series, s) => {
          const color = context.colorOf(series, count);
          series.values.forEach((value, c) => {
            if (value == null) return;
            const cross = centers[c]! - ((n - 1) * (thickness + GAP)) / 2 + s * (thickness + GAP);
            const d = barPath(true, zero, scale.map(value), cross, thickness, true);
            if (!d) return;
            parts.push(el("path", { d, fill: color }, tooltip(`${labels[c]}, ${series.name}: ${context.formatValue(value, columnKind)}`)));
            const end = scale.map(value);
            hoverMarks.push({ x: cross - thickness / 2, y: Math.min(zero, end), width: thickness, height: Math.abs(end - zero), heading: labels[c]!, lines: [{ text: `${series.name}: ${context.formatValue(value, columnKind)}`, color }] });
          });
        });
        for (const series of panel.lines) {
          const color = context.colorOf(series, count);
          const points = series.values.map((value, c) => (value == null ? null : { x: centers[c]!, y: scale.map(value) }));
          parts.push(strokePath(linePath(points), color));
          series.values.forEach((value, c) => {
            if (value == null) return;
            const y = scale.map(value);
            parts.push(dot(centers[c]!, y, 4, color, context, `${labels[c]}, ${series.name}: ${context.formatValue(value, panel.kind)}`));
            hoverMarks.push({ x: centers[c]! - 4, y: y - 4, width: 8, height: 8, heading: labels[c]!, lines: [{ text: `${series.name}: ${context.formatValue(value, panel.kind)}`, color }] });
          });
        }
      });
      // Left to right, top to bottom.
      hoverMarks.sort((a, b) => a.x + a.width / 2 - (b.x + b.width / 2) || a.y - b.y);
      addHoverMarks(context, hoverMarks);
      parts.push(bandLabels(labels, centers, band, lastPlot.y + lastPlot.height + 16, context));
      parts.push(axisTitles({ ...lastPlot, y: box.y, height: lastPlot.y + lastPlot.height - box.y }, box, context, xTitle, spec.axes?.y?.title));
      return parts.join("");
    },
  };
}

/** Counts of values in equal-width bins along the x column. */
const MAX_BINS = 200;

/**
 * Equal bins of a round width covering every value: about `wanted` of them, never more than 200.
 * `indexOf` gives the bin a value falls in; a value on an edge starts the next bin.
 */
export function histogramBins(values: readonly number[], wanted: number): { start: number; step: number; counts: number[]; indexOf: (value: number) => number } {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (values.length === 0) return { start: 0, step: 1, counts: [], indexOf: () => 0 };
  const tooLarge = () => new ChartError("value_out_of_range", "The histogram's values span a range too large for a number.");
  if (!Number.isFinite(max - min)) throw tooLarge();
  // Values within a few float steps of each other cannot be told apart by edges on a round grid: one bin from the minimum.
  if (isFloatNoise(min, max)) {
    // Equal values get a bin 1 wide, or about a hundredth of the value where adding 1 no longer changes it.
    const width = max > min ? max - min : min + 1 > min ? 1 : niceStep(Math.abs(min), 100);
    return { start: Math.min(min, Number.MAX_VALUE - width), step: width, counts: [values.length], indexOf: () => 0 };
  }
  let step = niceStep(max - min, wanted);
  // Rounding a span near the largest number up to a nice step can overflow.
  if (!Number.isFinite(step)) throw tooLarge();
  // A bin narrower than a few float steps has edges that round to the same number and cannot hold a value.
  const smallestStep = 4 * Number.EPSILON * Math.max(Math.abs(min), Math.abs(max));
  while (step < smallestStep) step = nextNiceStep(step);
  // The tolerance keeps float error at an edge from moving a value to the bin before.
  // Rounding in the multiplication can put the first edge just above the minimum, so it never goes above it.
  const startFor = (width: number) => Math.min(Math.floor(min / width + 1e-9) * width, min);
  const binFrom = (from: number, width: number, value: number) => Math.floor((value - from) / width + 1e-9);
  // Rounding the width down can need more bins than allowed: widen it until they cover the data.
  while (binFrom(startFor(step), step, max) + 1 > MAX_BINS) {
    step = nextNiceStep(step);
    if (!Number.isFinite(step)) throw tooLarge();
  }
  const start = startFor(step);
  const count = Math.max(1, binFrom(start, step, max) + 1);
  const indexOf = (value: number) => Math.max(0, Math.min(count - 1, binFrom(start, step, value)));
  const counts = new Array<number>(count).fill(0);
  for (const value of values) counts[indexOf(value)]!++;
  return { start, step, counts, indexOf };
}

export function histogramPlan(table: Table, spec: ChartSpec, context: ChartContext): ChartPlan {
  requireLinearValues(spec, "Histogram");
  const columns = columnsByName(table);
  const column = requireNumeric(columns, spec.x ?? spec.y?.[0], "x");
  const values: number[] = [];
  for (const row of selectRows(table, columns, spec.filter)) {
    const value = column.values[row];
    if (value != null) values.push(value);
  }
  const wanted = spec.bins ?? Math.max(5, Math.min(50, Math.ceil(Math.log2(Math.max(1, values.length))) + 1));
  const { start, step, counts } = histogramBins(values, wanted);
  const binCount = counts.length;
  const kind = kindOf(column);
  // Edge labels drop float noise but keep enough digits to tell bins of large values apart.
  const edge = (i: number) => {
    const value = Math.min(start + i * step, Number.MAX_VALUE);
    const digits = Math.min(17, Math.max(12, Math.ceil(Math.log10(Math.abs(value) / step || 1)) + 3));
    return Number(value.toPrecision(digits));
  };
  const edgeText = distinctLabels(Array.from({ length: binCount + 1 }, (_, i) => edge(i)), step, (value, how) => context.formatValue(value, kind, how));
  const range = (i: number) => `${edgeText[i]} to ${edgeText[i + 1]}`;
  const peak = counts.indexOf(Math.max(...counts));

  return {
    legend: [],
    legendDefault: "none",
    summary: values.length === 0 ? `Histogram of ${isolate(column.name)}, no values.` : `Histogram of ${isolate(column.name)}: ${values.length} values in ${binCount} bins from ${edgeText[0]} to ${edgeText[binCount]}. Most values fall in ${range(peak)}.`,
    table: { columns: [`${column.name} range`, "Count"], numeric: [false, true], rows: counts.map((count, i) => [range(i), String(count)]), totalRows: counts.length },
    notes: [],
    draw(box) {
      if (binCount === 0) return emptyPlot(box, context.theme);
      const { theme } = context;
      const xTitle = spec.axes?.x?.title ?? column.name;
      const yTitle = spec.axes?.y?.title ?? "Count";
      const yTicks = valueTicks(0, Math.max(...counts), box.height - 40, { type: "number" }, context, { zero: true, wholeNumbers: true });
      const plot: Box = { x: box.x + yTicks.labelWidth + 8 + (yTitle ? 18 : 0), y: box.y + 6, width: 0, height: 0 };
      plot.width = box.x + box.width - plot.x;
      plot.height = box.y + box.height - 22 - 18 - plot.y;
      const yScale = scaleFor(yTicks, plot.y + plot.height, plot.y);
      const xTicksRaw = linearTicks(edge(0), edge(binCount), Math.max(2, Math.round(plot.width / 80)));
      const xTicks: ValueTicks = { kind: "linear", ticks: { ...xTicksRaw, min: edge(0), max: edge(binCount), values: xTicksRaw.values.filter((v) => v >= edge(0) && v <= edge(binCount)) }, labels: [], labelWidth: 0 };
      xTicks.labels = distinctLabels(xTicks.ticks.values, xTicksRaw.step, (value, how) => context.formatValue(value, kind, how));
      if (xTicks.ticks.values.length === 0) {
        // No round number falls within a bin a few float steps wide: its edges are the ticks.
        xTicks.ticks.values = [edge(0), edge(binCount)];
        xTicks.labels = [edgeText[0]!, edgeText[binCount]!];
      }
      const xScale = scaleFor(xTicks, plot.x, plot.x + plot.width);
      const width = plot.width / binCount;
      const parts = [horizontalGrid(yTicks, yScale, plot, context), verticalGrid(xTicks, xScale, plot, context, false)];
      const base = yScale.map(0);
      const color = context.colorOf({ name: column.name, slot: 0 }, 1);
      counts.forEach((count, i) => {
        if (count === 0) return;
        // Touching bins keep a 2px surface gap.
        const d = barPath(true, base, yScale.map(count), plot.x + width * (i + 0.5), Math.max(0.5, width - GAP), true);
        parts.push(el("path", { d, fill: color }, tooltip(`${range(i)}: ${count}`)));
        const top = yScale.map(count);
        addHoverMark(context, { x: plot.x + width * i + GAP / 2, y: top, width: Math.max(0.5, width - GAP), height: Math.abs(base - top), heading: range(i), lines: [{ text: `Count: ${count}`, color }] });
      });
      parts.push(el("line", { x1: plot.x, x2: plot.x + plot.width, y1: base, y2: base, stroke: theme.axis, "stroke-width": 1, "shape-rendering": "crispEdges" }));
      parts.push(axisTitles(plot, box, context, xTitle, yTitle));
      return parts.join("");
    },
  };
}

