// renderChart: a table and a chart spec in, an accessible SVG string and an HTML table out.
// Deterministic: the same input gives the same characters in every runtime.

import { parseChartSpec, type ChartSpec, type ChartType } from "./spec.ts";
import type { Table } from "./table.ts";
import { type ThemeName, themeOf } from "./theme.ts";
import { barPlan, comboPlan, histogramPlan } from "./render/bars.ts";
import { kpiPlan } from "./render/figures.ts";
import { type ChartContext, type ChartHover, type ChartPlan, createContext, frameChart, idFrom, MAX_TABLE_ROWS, tableHtml } from "./render/frame.ts";
import { heatmapPlan } from "./render/heatmap.ts";
import { linePlan, sparklinePlan } from "./render/lines.ts";
import { pointPlan } from "./render/points.ts";
import { slicePlan } from "./render/slices.ts";
import { tableViewPlan } from "./render/table-view.ts";

export interface RenderOptions {
  theme?: ThemeName;
  /** viewBox size. The SVG has no fixed pixel size; it scales to its container. */
  width?: number;
  height?: number;
  /** Prefix for the ids of <title> and <desc>; unique per page. Derived from the spec when left out. */
  id?: string;
  /** Whether to paint the surface colour behind the chart. Default true. */
  background?: boolean;
}

export interface RenderedChart {
  /** The chart: <svg role="img"> with <title> and <desc>. Safe to inline in HTML. */
  svg: string;
  /** The plotted values as an HTML <table>, for screen readers, keyboard users and "show data". */
  table: string;
  /**
   * The text alternative used in <desc>: the spec's alt text, or one generated from the data.
   * Generated text wraps names in U+2068 and U+2069 (bidi isolates), which are invisible.
   */
  alt: string;
  /** Where the marks are and what to say about each, for a tooltip layer. Bounded; empty for charts without marks (KPI, table). */
  hover: ChartHover;
  width: number;
  height: number;
}

const DEFAULT_SIZE: Partial<Record<ChartType, [number, number]>> = {
  kpi: [320, 160],
  sparkline: [240, 48],
  pie: [520, 320],
  donut: [520, 320],
};

/** Charts whose shape is their own: they are scaled into a space, not redrawn for it. */
const FIXED_SHAPE: ReadonlySet<ChartType> = new Set(["pie", "donut", "kpi", "sparkline", "table"]);

/**
 * The `width` and `height` to give renderChart so a chart fills a space of this shape (in any unit), with
 * labels that read well when it is large, as on a slide. Empty for a chart that keeps its own shape.
 */
export function chartSizeIn(type: ChartType | undefined, space: { readonly width: number; readonly height: number }): Pick<RenderOptions, "width" | "height"> {
  if (type === undefined || FIXED_SHAPE.has(type) || !(space.width > 0) || !(space.height > 0)) return {};
  const ratio = Math.min(6, Math.max(0.5, space.width / space.height));
  // Low enough that text is about a slide's caption size, high enough for axis labels and a legend.
  const height = Math.max(640 / ratio, 220);
  return { width: height * ratio, height };
}

type Planner = (table: Table, spec: ChartSpec, context: ChartContext) => ChartPlan;

const PLANNERS: Record<ChartType, Planner> = {
  column: (t, s, c) => barPlan(t, s, c, true),
  bar: (t, s, c) => barPlan(t, s, c, false),
  line: (t, s, c) => linePlan(t, s, c, false),
  area: (t, s, c) => linePlan(t, s, c, true),
  scatter: (t, s, c) => pointPlan(t, s, c, false),
  bubble: (t, s, c) => pointPlan(t, s, c, true),
  pie: (t, s, c) => slicePlan(t, s, c, false),
  donut: (t, s, c) => slicePlan(t, s, c, true),
  histogram: histogramPlan,
  combo: comboPlan,
  kpi: kpiPlan,
  sparkline: sparklinePlan,
  heatmap: heatmapPlan,
  table: tableViewPlan,
};

/**
 * Draws a chart. The spec is checked with parseChartSpec first, so a spec from anywhere is safe to
 * pass. Throws ChartError when the spec names a missing column or one of the wrong type, or when a
 * histogram's values span a range too large for a number ("value_out_of_range").
 */
export function renderChart(table: Table, spec: ChartSpec | unknown, options: RenderOptions = {}): RenderedChart {
  const checked = parseChartSpec(spec);
  const [defaultWidth, defaultHeight] = DEFAULT_SIZE[checked.type] ?? [640, 400];
  const width = clamp(options.width ?? defaultWidth, 40, 4_000);
  const height = clamp(options.height ?? defaultHeight, 24, 4_000);
  const context = createContext(checked, themeOf(options.theme ?? "light"), width, height);
  const plan = PLANNERS[checked.type](table, checked, context);
  // The default id follows the data too, so two charts of one spec on a page don't share ids.
  const id = idFrom(options.id, JSON.stringify(checked) + plan.summary + JSON.stringify(plan.table.rows.slice(0, MAX_TABLE_ROWS)));
  const { svg, alt } = frameChart({ plan, context, id, background: options.background !== false });
  return { svg, table: tableHtml(plan.table, checked), alt, hover: context.hover, width, height };
}

function clamp(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : min;
}
