// Axes, gridlines and the shapes several chart types share: rounded bars and line paths.

import { ChartError } from "../error.ts";
import { decimalsForStep, distinctLabels, formatDate, type ValueKind } from "../format.ts";
import { continuousScale, type ContinuousScale, linearTicks, logTicks, timeTicks } from "../scale.ts";
import { el, fitText, num, textEl, textWidth, tooltip } from "../svg.ts";
import type { Box, ChartContext } from "./frame.ts";
import { TABULAR } from "./frame.ts";

export const AXIS_SIZE = 11;
const BAR_RADIUS = 4;

export interface ValueScaleOptions {
  log?: boolean;
  /** Whether the range must include zero. */
  zero?: boolean;
  /** Ticks are whole numbers, as for counts and years. */
  wholeNumbers?: boolean;
  /** About how many pixels between ticks. */
  spacing?: number;
}

/** Tick values and labels for a value range, before its pixel extent is known. */
export interface ValueTicks {
  kind: "linear" | "log" | "time";
  ticks: ReturnType<typeof linearTicks>;
  labels: string[];
  /** The widest label, in px. */
  labelWidth: number;
}

export function valueTicks(min: number, max: number, length: number, kind: ValueKind, context: ChartContext, options: ValueScaleOptions = {}): ValueTicks {
  const count = Math.max(2, Math.min(10, Math.round(length / (options.spacing ?? 56))));
  if (!Number.isFinite(min) || !Number.isFinite(max)) {
    min = 0;
    max = 1;
  }
  if (kind.type === "date") {
    const ticks = timeTicks(min, max, count);
    const chosen = context.spec.format?.date;
    const format = chosen && chosen !== "auto" ? chosen : ticks.format;
    const labels = ticks.values.map((value) => formatDate(value, format));
    return { kind: "time", ticks, labels, labelWidth: widest(labels) };
  }
  if (options.log) {
    if (min <= 0) throw new ChartError("invalid_spec", "A log scale needs every value above zero.");
    const ticks = logTicks(min, max);
    // One style per axis: compact throughout once any tick reaches 10,000.
    const compact = ticks.max >= 10_000;
    const labels = ticks.values.map((value) => context.formatValue(value, kind, { compact, compactFrom: 1_000 }));
    return { kind: "log", ticks, labels, labelWidth: widest(labels) };
  }
  if (options.zero) {
    min = Math.min(0, min);
    max = Math.max(0, max);
  }
  const ticks = linearTicks(min, max, count, options.wholeNumbers);
  const compact = Math.max(Math.abs(ticks.min), Math.abs(ticks.max)) >= 10_000;
  const labels = distinctLabels(ticks.values, ticks.step, (value, how) => context.formatValue(value, kind, how), compact ? { compact, compactFrom: 1_000 } : { decimals: decimalsForStep(ticks.step) });
  return { kind: "linear", ticks, labels, labelWidth: widest(labels) };
}

function widest(labels: readonly string[]): number {
  let width = 0;
  for (const label of labels) width = Math.max(width, textWidth(label, AXIS_SIZE));
  return width;
}

export function scaleFor(ticks: ValueTicks, from: number, to: number): ContinuousScale {
  return continuousScale(ticks.kind, ticks.ticks, from, to);
}

/** Horizontal gridlines with value labels on the left, and the zero line in the axis colour. */
export function horizontalGrid(ticks: ValueTicks, scale: ContinuousScale, plot: Box, context: ChartContext): string {
  const { theme } = context;
  const parts: string[] = [];
  ticks.ticks.values.forEach((value, i) => {
    const y = scale.map(value);
    const isBase = value === 0 || (i === 0 && ticks.kind !== "linear");
    parts.push(el("line", { x1: plot.x, x2: plot.x + plot.width, y1: y, y2: y, stroke: isBase ? theme.axis : theme.grid, "stroke-width": 1, "shape-rendering": "crispEdges" }));
    parts.push(textEl(ticks.labels[i]!, { x: plot.x - 8, y: y + 4, "text-anchor": "end", "font-size": AXIS_SIZE, fill: theme.textSecondary, style: TABULAR }));
  });
  return el("g", { "aria-hidden": "true" }, ...parts);
}

/** The width of an axis label, whose digits all take the width of the widest (`TABULAR`): about 0.65em in common system fonts, more than `textWidth` counts. */
function numberWidth(label: string): number {
  return textWidth(label.replace(/\d/g, ""), AXIS_SIZE) + (label.match(/\d/g)?.length ?? 0) * 0.65 * AXIS_SIZE;
}

/** Labels closer than this read as one, in px. */
const LABEL_GAP = 2;

/** Vertical gridlines with value labels below, thinned so labels never touch. */
export function verticalGrid(ticks: ValueTicks, scale: ContinuousScale, plot: Box, context: ChartContext, withLines = true): string {
  const { theme } = context;
  const parts: string[] = [];
  const positions = ticks.ticks.values.map((value) => scale.map(value));
  const every = thinning(ticks.labels, positions);
  /** The labels drawn so far: where each ends, and its place in `parts`. */
  const drawn: { right: number; at: number }[] = [];
  ticks.ticks.values.forEach((value, i) => {
    const x = positions[i]!;
    if (x < plot.x - 1 || x > plot.x + plot.width + 1) return;
    const isBase = value === 0 && ticks.kind === "linear";
    if (withLines) parts.push(el("line", { x1: x, x2: x, y1: plot.y, y2: plot.y + plot.height, stroke: isBase ? theme.axis : theme.grid, "stroke-width": 1, "shape-rendering": "crispEdges" }));
    if (i % every !== 0) return;
    // A label centred past either end of the plot is anchored inward, clear of the value labels.
    const label = ticks.labels[i]!;
    const half = textWidth(label, AXIS_SIZE) / 2;
    const anchor = x - half < plot.x ? "start" : x + half > plot.x + plot.width ? "end" : "middle";
    const at = anchor === "start" ? Math.max(x - half, plot.x) : anchor === "end" ? Math.min(x + half, plot.x + plot.width) : x;
    const width = numberWidth(label);
    const left = anchor === "start" ? at : anchor === "end" ? at - width : at - width / 2;
    const touches = () => drawn.length > 0 && left < drawn.at(-1)!.right + LABEL_GAP;
    // Anchoring inward can put a label on its neighbour's place. The ends of the axis keep theirs, the first before the last.
    if (anchor === "end") while (drawn.length > 1 && touches()) parts[drawn.pop()!.at] = "";
    if (touches()) return;
    drawn.push({ right: left + width, at: parts.length });
    parts.push(textEl(label, { x: at, y: plot.y + plot.height + 16, "text-anchor": anchor, "font-size": AXIS_SIZE, fill: theme.textSecondary, style: TABULAR }));
  });
  return el("g", { "aria-hidden": "true" }, ...parts);
}

/** Show every n-th label so neighbours keep at least 8px between them. */
export function thinning(labels: readonly string[], positions: readonly number[]): number {
  if (labels.length < 2) return 1;
  const gap = Math.abs(positions[1]! - positions[0]!) || 1;
  const widest = Math.max(...labels.map((label) => textWidth(label, AXIS_SIZE)));
  return Math.max(1, Math.ceil((widest + 8) / gap));
}

/** Category labels centred under each band, thinned and cut to fit. */
export function bandLabels(labels: readonly string[], centers: readonly number[], band: number, y: number, context: ChartContext): string {
  const fitted = labels.map((label) => fitText(label, 120, AXIS_SIZE));
  const every = thinning(fitted, centers);
  const room = band * every - 6;
  const parts = fitted.map((label, i) =>
    i % every === 0 ? textEl(fitText(label, room, AXIS_SIZE), { x: centers[i]!, y, "text-anchor": "middle", "font-size": AXIS_SIZE, fill: context.theme.textSecondary }) : "",
  );
  return el("g", { "aria-hidden": "true" }, ...parts);
}

/** Axis titles: the x title centred under the plot, the y title turned along the left edge. */
export function axisTitles(plot: Box, outer: Box, context: ChartContext, xTitle: string | undefined, yTitle: string | undefined): string {
  const parts: string[] = [];
  const { theme } = context;
  if (xTitle) parts.push(textEl(fitText(xTitle, plot.width, AXIS_SIZE + 1), { x: plot.x + plot.width / 2, y: outer.y + outer.height - 2, "text-anchor": "middle", "font-size": AXIS_SIZE + 1, fill: theme.textSecondary }));
  if (yTitle) {
    const x = outer.x + AXIS_SIZE + 1;
    const y = plot.y + plot.height / 2;
    parts.push(textEl(fitText(yTitle, plot.height, AXIS_SIZE + 1), { x, y, transform: `rotate(-90 ${num(x)} ${num(y)})`, "text-anchor": "middle", "font-size": AXIS_SIZE + 1, fill: theme.textSecondary }));
  }
  return parts.join("");
}

/**
 * A bar from `base` to `end` along the value axis, centred on `cross`. The data end has 4px rounded
 * corners when `isRounded`; the base end stays square. Vertical bars grow up for positive values.
 */
export function barPath(vertical: boolean, base: number, end: number, cross: number, thickness: number, isRounded: boolean): string {
  const length = Math.abs(end - base);
  if (length < 0.01 || thickness <= 0) return "";
  const r = isRounded ? Math.min(BAR_RADIUS, thickness / 2, length) : 0;
  const dir = Math.sign(end - base);
  const a = cross - thickness / 2;
  const b = cross + thickness / 2;
  const back = end - dir * r;
  if (vertical) {
    return r === 0
      ? `M${num(a)} ${num(base)}V${num(end)}H${num(b)}V${num(base)}Z`
      : `M${num(a)} ${num(base)}V${num(back)}Q${num(a)} ${num(end)} ${num(a + r)} ${num(end)}H${num(b - r)}Q${num(b)} ${num(end)} ${num(b)} ${num(back)}V${num(base)}Z`;
  }
  return r === 0
    ? `M${num(base)} ${num(a)}H${num(end)}V${num(b)}H${num(base)}Z`
    : `M${num(base)} ${num(a)}H${num(back)}Q${num(end)} ${num(a)} ${num(end)} ${num(a + r)}V${num(b - r)}Q${num(end)} ${num(b)} ${num(back)} ${num(b)}H${num(base)}Z`;
}

/** A path through points, broken where a value is missing. */
export function linePath(points: readonly ({ x: number; y: number } | null)[]): string {
  let path = "";
  let isDrawing = false;
  for (const point of points) {
    if (!point) {
      isDrawing = false;
      continue;
    }
    path += `${isDrawing ? "L" : "M"}${num(point.x)} ${num(point.y)}`;
    isDrawing = true;
  }
  return path;
}

/** A 2px line, round joins and caps. */
export function strokePath(d: string, color: string): string {
  return d ? el("path", { d, fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }) : "";
}

/** A dot of radius 4 or more with a 2px ring in the surface colour. */
export function dot(x: number, y: number, r: number, color: string, context: ChartContext, title?: string): string {
  const attributes = { cx: x, cy: y, r, fill: color, stroke: context.theme.surface, "stroke-width": 2 };
  return title ? el("circle", attributes, tooltip(title)) : el("circle", attributes);
}

