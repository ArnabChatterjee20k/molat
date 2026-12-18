// What every chart shares: the accessible <svg> wrapper, title, legend, caption, source line, and
// the HTML table that carries the same values for screen readers and keyboard users.

import { isSafeLinkUrl } from "@molat/engine";
import { formatDate, formatNumber, type NumberTextOptions, type ValueKind } from "../format.ts";
import { OTHER_SLOT } from "../prepare.ts";
import type { ChartSpec, LegendPosition } from "../spec.ts";
import { el, escapeText, fitText, isolate, num, textEl, textWidth } from "../svg.ts";
import type { ChartTheme } from "../theme.ts";

export const FONT_FAMILY = "system-ui, -apple-system, 'Segoe UI', sans-serif";
export const TABULAR = "font-variant-numeric:tabular-nums";
const PAD = 16;
const TITLE_SIZE = 15;
const SMALL = 12;
const LEGEND_ROW = 20;
/** Rows the table view and the HTML fallback list; the rest are counted. */
export const MAX_TABLE_ROWS = 1_000;

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LegendItem {
  name: string;
  color: string;
  shape: "square" | "line" | "dot";
}

/** The values a chart shows, as rows of text: the table view and the HTML fallback. */
export interface TableView {
  columns: string[];
  /** Which columns hold numbers, aligned right. */
  numeric: boolean[];
  /** The first MAX_TABLE_ROWS rows. */
  rows: string[][];
  /** How many rows there are in all. */
  totalRows: number;
}

/** What a chart type works out before layout: everything but its drawing. */
export interface ChartPlan {
  legend: LegendItem[];
  /** Where the legend goes when the spec says "auto". */
  legendDefault: Exclude<LegendPosition, "auto">;
  /** One or two plain sentences describing the data, used when the spec has no alt text. */
  summary: string;
  table: TableView;
  /** Short notes under the chart, such as "Showing 100 of 240 categories." */
  notes: string[];
  /** Space around the chart; 16 when left out. */
  padding?: number;
  /** False when the chart is too small to print its title; it stays in <title>. */
  showsTitle?: boolean;
  draw(box: Box): string;
}

/** One line of a hover tooltip: text, and the colour of the series it names when it has one. */
export interface HoverLine {
  text: string;
  color?: string;
}

/** A mark a tooltip can describe: where it is in viewBox units, and what to say about it. */
export interface HoverMark {
  x: number;
  y: number;
  width: number;
  height: number;
  heading?: string;
  lines: HoverLine[];
  /** A ring sector (slices): a pointer is over the mark when it is inside the sector, not just the box. Angles run clockwise from 12 o'clock. */
  sector?: { cx: number; cy: number; inner: number; outer: number; from: number; to: number };
}

/** The values at one x on a line or area chart: `y` is where each series' point is drawn. */
export interface HoverColumn {
  x: number;
  heading: string;
  lines: (HoverLine & { y: number })[];
}

/**
 * What a tooltip layer needs, worked out while the chart is laid out, so hovering never draws again.
 * Marks and columns are capped at MAX_HOVER_ITEMS each; coordinates are in the SVG's viewBox.
 */
export interface ChartHover {
  /** The plot area of a line or area chart, where the crosshair runs. */
  plot: Box | null;
  /** Line and area charts: one entry per x (every nth x when there are more than MAX_HOVER_ITEMS). */
  columns: HoverColumn[];
  /** Bars, dots, cells and slices, in reading order. */
  marks: HoverMark[];
}

/** The most marks, and the most columns, a chart records for tooltips. */
export const MAX_HOVER_ITEMS = 2_000;

const tenth = (value: number): number => (Number.isFinite(value) ? Math.round(value * 10) / 10 : 0);

/** Records a mark for the tooltip layer, rounding its box; marks past the cap are dropped (see addHoverMarks to thin evenly). */
export function addHoverMark(context: ChartContext, mark: HoverMark): void {
  if (context.hover.marks.length >= MAX_HOVER_ITEMS) return;
  context.hover.marks.push({ ...mark, x: tenth(mark.x), y: tenth(mark.y), width: tenth(mark.width), height: tenth(mark.height) });
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/**
 * Records marks for the tooltip layer. Past MAX_HOVER_ITEMS it keeps exactly that many, spread over the whole list
 * (mark i is kept when i times a step coprime to the count, modulo the count, falls under the budget), so a row,
 * a column or a series is never dropped as a whole the way a fixed stride drops them.
 */
export function addHoverMarks(context: ChartContext, marks: readonly HoverMark[]): void {
  const count = marks.length;
  if (count <= MAX_HOVER_ITEMS) {
    for (const mark of marks) addHoverMark(context, mark);
    return;
  }
  let step = Math.max(1, Math.round(count * 0.6180339887));
  while (gcd(step, count) !== 1) step++;
  for (let i = 0; i < count; i++) if ((i * step) % count < MAX_HOVER_ITEMS) addHoverMark(context, marks[i]!);
}

/** The context every chart type draws with. */
export interface ChartContext {
  spec: ChartSpec;
  /** Filled by the chart's draw step, for the tooltip layer. */
  hover: ChartHover;
  theme: ChartTheme;
  width: number;
  height: number;
  colorOf(series: { name: string; slot: number }, seriesCount: number): string;
  /** A value as a label in the spec's number format. */
  formatValue(value: number, kind: ValueKind, options?: NumberTextOptions): string;
  /** An x value (number, date or label) as text. */
  formatX(value: number | string, kind: ValueKind): string;
}

export function createContext(spec: ChartSpec, theme: ChartTheme, width: number, height: number): ChartContext {
  const custom = new Map(Object.entries(spec.colors ?? {}));
  return {
    spec,
    theme,
    width,
    height,
    hover: { plot: null, columns: [], marks: [] },
    colorOf(series, seriesCount) {
      const own = custom.get(series.name);
      if (own) return own;
      if (series.slot === OTHER_SLOT) return theme.muted;
      const palette = spec.palette ?? "categorical";
      if (palette === "emphasis") {
        const highlighted = spec.highlight === undefined ? series.slot === 0 : series.name === spec.highlight;
        return highlighted ? theme.series[0]! : theme.muted;
      }
      if (palette === "sequential") {
        const steps = theme.ordinal;
        const index = seriesCount <= 1 ? 2 : Math.round((series.slot / (seriesCount - 1)) * (steps.length - 1));
        return steps[Math.min(steps.length - 1, index)]!;
      }
      return theme.series[series.slot] ?? theme.muted;
    },
    formatValue(value, kind, options) {
      return formatNumber(value, kind, spec.format?.number, options);
    },
    formatX(value, kind) {
      if (typeof value === "string") return value;
      if (kind.type === "date") {
        const chosen = spec.format?.date;
        return formatDate(value, chosen && chosen !== "auto" ? chosen : (kind.dateFormat ?? "auto"));
      }
      return formatNumber(value, kind, spec.format?.number);
    },
  };
}

/** Words wrapped to lines no wider than `maxWidth`, at most `maxLines`, the last one cut. */
export function wrapText(text: string, maxWidth: number, fontSize: number, maxLines: number): string[] {
  const words = text.slice(0, 2_000).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (textWidth(next, fontSize) <= maxWidth || !line) {
      line = next;
      continue;
    }
    lines.push(line);
    line = word;
    if (lines.length === maxLines) break;
  }
  if (lines.length < maxLines && line) lines.push(line);
  if (lines.length === maxLines && words.join(" ") !== lines.join(" ")) lines[maxLines - 1] = `${lines[maxLines - 1]}…`;
  return lines.map((each) => fitText(each, maxWidth, fontSize));
}

interface LegendLayout {
  width: number;
  height: number;
  draw(x: number, y: number): string;
}

function legendLayout(items: readonly LegendItem[], position: "top" | "bottom" | "right", maxWidth: number, theme: ChartTheme): LegendLayout {
  const labelWidth = (name: string) => Math.min(textWidth(name, SMALL), 160);
  const swatch = (item: LegendItem, x: number, y: number) => {
    if (item.shape === "line") return el("rect", { x, y: y - 1, width: 12, height: 2, rx: 1, fill: item.color });
    if (item.shape === "dot") return el("circle", { cx: x + 5, cy: y, r: 4, fill: item.color });
    return el("rect", { x, y: y - 5, width: 10, height: 10, rx: 2, fill: item.color });
  };
  const entry = (item: LegendItem, x: number, y: number) =>
    el("g", {}, swatch(item, x, y), textEl(fitText(item.name, 160, SMALL), { x: x + 16, y: y + 4, "font-size": SMALL, fill: theme.textSecondary }));

  if (position === "right") {
    const width = 16 + Math.max(...items.map((item) => labelWidth(item.name)));
    return {
      width: width + PAD,
      height: items.length * LEGEND_ROW,
      draw: (x, y) => el("g", { "aria-hidden": "true" }, ...items.map((item, i) => entry(item, x + PAD, y + LEGEND_ROW / 2 + i * LEGEND_ROW))),
    };
  }
  const placed: { item: LegendItem; dx: number; row: number }[] = [];
  let dx = 0;
  let row = 0;
  for (const item of items) {
    const width = 16 + labelWidth(item.name) + 16;
    if (dx > 0 && dx + width > maxWidth) {
      row++;
      dx = 0;
    }
    placed.push({ item, dx, row });
    dx += width;
  }
  return {
    width: maxWidth,
    height: (row + 1) * LEGEND_ROW,
    draw: (x, y) => el("g", { "aria-hidden": "true" }, ...placed.map(({ item, dx: offset, row: r }) => entry(item, x + offset, y + LEGEND_ROW / 2 + r * LEGEND_ROW))),
  };
}

/** A short id safe in an XML id attribute. */
export function idFrom(prefix: string | undefined, seed: string): string {
  const cleaned = (prefix ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  if (cleaned && /^[A-Za-z]/.test(cleaned)) return cleaned;
  // FNV-1a, so the default id is stable for the same chart and differs between charts.
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `molat-chart-${hash.toString(36)}`;
}

export interface FrameInput {
  plan: ChartPlan;
  context: ChartContext;
  id: string;
  background: boolean;
}

/** The finished <svg>: title, legend, plot, caption, notes and source, with accessible names. */
export function frameChart({ plan, context, id, background }: FrameInput): { svg: string; alt: string } {
  const { spec, theme, width, height } = context;
  const pad = plan.padding ?? PAD;
  const inner = width - pad * 2;
  const parts: string[] = [];
  let top = pad;
  let bottom = height - pad;

  if (spec.title && plan.showsTitle !== false) {
    const lines = wrapText(spec.title, inner, TITLE_SIZE, 2);
    lines.forEach((line, i) => parts.push(textEl(line, { x: pad, y: top + TITLE_SIZE + i * 20, "font-size": TITLE_SIZE, "font-weight": 600, fill: theme.textPrimary })));
    top += lines.length * 20 + 8;
  }

  const footer: string[] = [];
  if (spec.caption) footer.push(...wrapText(spec.caption, inner, SMALL, 3));
  footer.push(...plan.notes.map((note) => fitText(note, inner, SMALL)));
  if (spec.source?.name || spec.source?.url) footer.push(fitText(`Source: ${spec.source.name || spec.source.url}`, inner, SMALL));
  if (footer.length > 0) {
    bottom -= footer.length * 16;
    footer.forEach((line, i) => parts.push(textEl(line, { x: pad, y: bottom + 16 + i * 16 - 3, "font-size": SMALL, fill: theme.textSecondary })));
    bottom -= 6;
  }

  const position = spec.legend === undefined || spec.legend === "auto" ? plan.legendDefault : spec.legend;
  const plot: Box = { x: pad, y: top, width: inner, height: 0 };
  if (plan.legend.length > 0 && position !== "none") {
    const legend = legendLayout(plan.legend, position, inner, theme);
    if (position === "top") {
      parts.push(legend.draw(pad, top));
      plot.y = top + legend.height + 8;
    } else if (position === "bottom") {
      bottom -= legend.height;
      parts.push(legend.draw(pad, bottom + 4));
      bottom -= 8;
    } else {
      plot.width = Math.max(inner / 2, inner - legend.width);
      parts.push(legend.draw(pad + plot.width, plot.y));
    }
  }
  plot.height = Math.max(20, bottom - plot.y);

  const alt = spec.alt ?? [spec.title === undefined ? undefined : isolate(spec.title), plan.summary].filter(Boolean).join(". ");
  const titleText = spec.title ?? "Chart";
  const svg = el(
    "svg",
    {
      xmlns: "http://www.w3.org/2000/svg",
      viewBox: `0 0 ${num(width)} ${num(height)}`,
      role: "img",
      "aria-labelledby": `${id}-title ${id}-desc`,
      "font-family": FONT_FAMILY,
    },
    el("title", { id: `${id}-title` }, escapeText(titleText)),
    el("desc", { id: `${id}-desc` }, escapeText(alt)),
    background ? el("rect", { width, height, fill: theme.surface }) : "",
    ...parts,
    plan.draw(plot),
  );
  return { svg, alt };
}

/** The values as an HTML table, with the title as caption and a link to the source when it is safe. */
export function tableHtml(view: TableView, spec: ChartSpec): string {
  const captionParts: string[] = [];
  // Title and source share the caption line, so each is isolated from the other; each cell takes
  // its direction from its own text.
  if (spec.title) captionParts.push(`<bdi>${escapeText(spec.title)}</bdi>`);
  const source = spec.source;
  if (source?.url || source?.name) {
    const label = `<bdi>${escapeText(source.name || source.url || "")}</bdi>`;
    // A data source links out only to an absolute web address.
    const link = source.url && isSafeLinkUrl(source.url) && /^https?:\/\//i.test(source.url) ? el("a", { href: source.url, rel: "noopener noreferrer" }, label) : label;
    captionParts.push(`Source: ${link}`);
  }
  const caption = captionParts.length > 0 ? `<caption>${captionParts.join(". ")}</caption>` : "";
  const head = `<thead><tr>${view.columns.map((column) => `<th scope="col" dir="auto">${escapeText(column)}</th>`).join("")}</tr></thead>`;
  const shown = view.rows.slice(0, MAX_TABLE_ROWS);
  const more = Math.max(0, view.totalRows - shown.length);
  const body = shown.map(
    (row) => `<tr>${row.map((cell, i) => (i === 0 ? `<th scope="row" dir="auto">${escapeText(cell)}</th>` : `<td${view.numeric[i] ? ' class="number"' : ' dir="auto"'}>${escapeText(cell)}</td>`)).join("")}</tr>`,
  );
  if (more > 0) {
    body.push(`<tr><td colspan="${view.columns.length}">${escapeText(`and ${more} more ${more === 1 ? "row" : "rows"}`)}</td></tr>`);
  }
  return `<table class="molat-chart-table">${caption}${head}<tbody>${body.join("")}</tbody></table>`;
}

/** A centred message where a chart would be, such as "No data". */
export function emptyPlot(box: Box, theme: ChartTheme, message = "No data"): string {
  return textEl(message, { x: box.x + box.width / 2, y: box.y + box.height / 2, "text-anchor": "middle", "font-size": 13, fill: theme.textSecondary });
}
