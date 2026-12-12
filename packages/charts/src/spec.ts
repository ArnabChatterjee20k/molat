// The chart spec: the JSON a chart block stores and an agent writes. It names columns of the table
// and says how to draw them; the data stays in the table. Versioned so stored charts keep working.

import { ChartError } from "./error.ts";
import { MAX_COLUMN_NAME_LENGTH } from "./table.ts";

export const CHART_SPEC_VERSION = 1;

export const CHART_TYPES = [
  "column",
  "bar",
  "line",
  "area",
  "scatter",
  "bubble",
  "pie",
  "donut",
  "histogram",
  "combo",
  "kpi",
  "sparkline",
  "heatmap",
  "table",
] as const;

/** column: vertical bars. bar: horizontal bars. combo: columns with one or more lines. */
export type ChartType = (typeof CHART_TYPES)[number];
export type Aggregate = "none" | "sum" | "mean" | "count" | "min" | "max";
export type Stacking = "none" | "stacked" | "percent";
export type FilterOp = "eq" | "ne" | "lt" | "lte" | "gt" | "gte" | "in" | "contains" | "present";
export type LegendPosition = "auto" | "top" | "bottom" | "right" | "none";
export type PaletteName = "categorical" | "sequential" | "emphasis";
export type DateFormat = "auto" | "YYYY-MM-DD" | "YYYY-MM" | "YYYY" | "MMM YYYY" | "MMM D" | "D MMM YYYY" | "YYYY-MM-DD HH:mm" | "HH:mm" | "HH:mm:ss";

export interface AxisSpec {
  title?: string;
  scale?: "linear" | "log";
  /** Whether the value axis starts at zero. Always true for bars, columns, areas and histograms. */
  zero?: boolean;
}

/** Keeps the rows where `column` compares to `value`. Dates compare as ISO strings or timestamps. */
export interface FilterSpec {
  column: string;
  op: FilterOp;
  value?: string | number | (string | number)[];
}

export interface SortSpec {
  by: "x" | "y";
  order: "asc" | "desc";
}

export interface NumberFormat {
  /** auto: as the column was written (percent, currency) with compact axis ticks past 10,000. */
  style?: "auto" | "plain" | "compact" | "percent" | "currency";
  /** Digits after the decimal point, 0 to 6. */
  decimals?: number;
  /** Currency symbol for style "currency", up to 4 characters. */
  currency?: string;
}

export interface ChartSpec {
  version: typeof CHART_SPEC_VERSION;
  type: ChartType;
  /** The column along the category or horizontal axis. Rows with the same x are grouped. */
  x?: string;
  /** The value columns. Each is one series unless `series` splits rows into series. */
  y?: string[];
  /** A column whose values split rows into series (long format). Used with one y column. */
  series?: string;
  /** Bubble size column. */
  size?: string;
  /** Combo: the y columns drawn as lines; the others are columns. Defaults to the last y column. */
  lines?: string[];
  /** Combo: whether the lines share the columns' scale or get their own panel below, on one x axis. */
  lineScale?: "auto" | "shared" | "separate";
  /** How rows with the same x (and series) combine. Defaults to sum; scatter and bubble plot rows. */
  aggregate?: Aggregate;
  filter?: FilterSpec[];
  sort?: SortSpec;
  stack?: Stacking;
  /** Histogram bin count, 1 to 200. Chosen from the data when left out. */
  bins?: number;
  axes?: { x?: AxisSpec; y?: AxisSpec };
  format?: { number?: NumberFormat; date?: DateFormat };
  legend?: LegendPosition;
  palette?: PaletteName;
  /** With palette "emphasis", the series drawn in the accent colour; the rest are grey. */
  highlight?: string;
  /** Colours per series name, as #rrggbb. */
  colors?: Record<string, string>;
  /** Value labels on bar ends, line ends, slices and cells. */
  labels?: boolean;
  title?: string;
  caption?: string;
  /** Text alternative read by screen readers. Generated from the data when left out. */
  alt?: string;
  /** Where the data comes from, shown under the chart. The URL is linked only when it is safe. */
  source?: { name?: string; url?: string };
}

const MAX_SPEC_LENGTH = 65_536;
const MAX_NAME = MAX_COLUMN_NAME_LENGTH;
const MAX_TEXT = 2_000;
const MAX_LIST = 32;
const MAX_FILTER_VALUES = 256;
const MAX_COLORS = 64;

const KEYS = new Set([
  "version", "type", "x", "y", "series", "size", "lines", "lineScale", "aggregate", "filter", "sort", "stack", "bins",
  "axes", "format", "legend", "palette", "highlight", "colors", "labels", "title", "caption", "alt", "source",
]);

/**
 * A chart spec from JSON text or a parsed value, checked field by field. Returns a fresh object.
 * Fields this version doesn't know, written by a newer client, are kept as they are (when they are
 * plain JSON within the size limits) so the spec round-trips, and are not used for drawing. The
 * whole spec, kept fields included, must fit in 65,536 characters of JSON however it arrives.
 * Throws ChartError("invalid_spec" | "unsupported_version").
 */
export function parseChartSpec(input: unknown): ChartSpec {
  let value = input;
  if (typeof input === "string") {
    if (input.length > MAX_SPEC_LENGTH) throw invalid(`The spec is ${input.length} characters; the limit is ${MAX_SPEC_LENGTH}.`);
    try {
      value = JSON.parse(input);
    } catch {
      throw invalid("The spec is not valid JSON.");
    }
  }
  const raw = record(value, "spec");
  if (raw.version !== CHART_SPEC_VERSION) {
    if (typeof raw.version === "number") throw new ChartError("unsupported_version", `Chart spec version ${raw.version} is not supported; this reader knows version ${CHART_SPEC_VERSION}.`);
    throw invalid(`spec.version must be ${CHART_SPEC_VERSION}.`);
  }
  const budget = { nodes: MAX_KEPT_NODES, characters: MAX_SPEC_LENGTH };
  const spec: ChartSpec = { version: CHART_SPEC_VERSION, type: oneOf(raw.type, CHART_TYPES, "spec.type") };
  if (raw.x !== undefined) spec.x = text(raw.x, "spec.x", MAX_NAME);
  if (raw.y !== undefined) spec.y = list(raw.y, "spec.y", MAX_LIST).map((item, i) => text(item, `spec.y[${i}]`, MAX_NAME));
  if (raw.series !== undefined) spec.series = text(raw.series, "spec.series", MAX_NAME);
  if (raw.size !== undefined) spec.size = text(raw.size, "spec.size", MAX_NAME);
  if (raw.lines !== undefined) spec.lines = list(raw.lines, "spec.lines", MAX_LIST).map((item, i) => text(item, `spec.lines[${i}]`, MAX_NAME));
  if (raw.lineScale !== undefined) spec.lineScale = oneOf(raw.lineScale, ["auto", "shared", "separate"] as const, "spec.lineScale");
  if (raw.aggregate !== undefined) spec.aggregate = oneOf(raw.aggregate, ["none", "sum", "mean", "count", "min", "max"] as const, "spec.aggregate");
  if (raw.filter !== undefined) spec.filter = list(raw.filter, "spec.filter", MAX_LIST).map((item, i) => filter(item, `spec.filter[${i}]`, budget));
  if (raw.sort !== undefined) {
    const sort = record(raw.sort, "spec.sort");
    spec.sort = { by: oneOf(own(sort, "by"), ["x", "y"] as const, "spec.sort.by"), order: oneOf(own(sort, "order") ?? "asc", ["asc", "desc"] as const, "spec.sort.order") };
    keepUnknown(sort, ["by", "order"], spec.sort, "spec.sort", budget);
  }
  if (raw.stack !== undefined) spec.stack = oneOf(raw.stack, ["none", "stacked", "percent"] as const, "spec.stack");
  if (raw.bins !== undefined) spec.bins = integer(raw.bins, "spec.bins", 1, 200);
  if (raw.axes !== undefined) {
    const axes = record(raw.axes, "spec.axes");
    spec.axes = {};
    for (const name of ["x", "y"] as const) {
      const value = own(axes, name);
      if (value !== undefined) spec.axes[name] = axis(value, `spec.axes.${name}`, budget);
    }
    keepUnknown(axes, ["x", "y"], spec.axes, "spec.axes", budget);
  }
  if (raw.format !== undefined) {
    const format = record(raw.format, "spec.format");
    spec.format = {};
    if (own(format, "number") !== undefined) spec.format.number = numberFormat(format.number, budget);
    keepUnknown(format, ["number", "date"], spec.format, "spec.format", budget);
    if (own(format, "date") !== undefined) {
      spec.format.date = oneOf(format.date, ["auto", "YYYY-MM-DD", "YYYY-MM", "YYYY", "MMM YYYY", "MMM D", "D MMM YYYY", "YYYY-MM-DD HH:mm", "HH:mm", "HH:mm:ss"] as const, "spec.format.date");
    }
  }
  if (raw.legend !== undefined) spec.legend = oneOf(raw.legend, ["auto", "top", "bottom", "right", "none"] as const, "spec.legend");
  if (raw.palette !== undefined) spec.palette = oneOf(raw.palette, ["categorical", "sequential", "emphasis"] as const, "spec.palette");
  if (raw.highlight !== undefined) spec.highlight = text(raw.highlight, "spec.highlight", MAX_NAME);
  if (raw.colors !== undefined) spec.colors = colors(raw.colors);
  if (raw.labels !== undefined) spec.labels = bool(raw.labels, "spec.labels");
  for (const key of ["title", "caption", "alt"] as const) if (raw[key] !== undefined) spec[key] = text(raw[key], `spec.${key}`, MAX_TEXT);
  if (raw.source !== undefined) {
    const source = record(raw.source, "spec.source");
    spec.source = {};
    if (source.name !== undefined) spec.source.name = text(source.name, "spec.source.name", MAX_NAME);
    if (source.url !== undefined) spec.source.url = text(source.url, "spec.source.url", MAX_TEXT);
    keepUnknown(source, ["name", "url"], spec.source, "spec.source", budget);
  }
  keepUnknown(raw, KEYS, spec, "spec", budget);
  // A spec that arrived as an object must still fit the limit as JSON, so it re-reads from its own text.
  const length = JSON.stringify(spec).length;
  if (length > MAX_SPEC_LENGTH) throw invalid(`The spec is ${length} characters as JSON; the limit is ${MAX_SPEC_LENGTH}.`);
  return spec;
}

/** How many JSON values the unknown fields of one spec may hold in all. */
const MAX_KEPT_NODES = 4_096;
const MAX_KEPT_DEPTH = 16;

interface KeptBudget {
  nodes: number;
  /** Characters of field names and strings the unknown fields may still hold. */
  characters: number;
}

/**
 * Copies the fields of `raw` not in `known` onto `target`, as plain JSON. Keys are defined, not
 * assigned, so "__proto__" stays an ordinary field.
 */
function keepUnknown(raw: Record<string, unknown>, known: ReadonlySet<string> | readonly string[], target: object, path: string, budget: KeptBudget): void {
  const isKnown = (key: string) => ("has" in known ? known.has(key) : known.includes(key));
  for (const key of Object.keys(raw)) {
    if (isKnown(key)) continue;
    const label = `${path}.${key.slice(0, 40)}`;
    if (key.length > MAX_NAME) throw invalid(`${path} has a field name longer than ${MAX_NAME} characters.`);
    spendCharacters(key.length, budget);
    Object.defineProperty(target, key, { value: plainJson(raw[key], label, budget, 0), enumerable: true, writable: true, configurable: true });
  }
}

/** A copy of a JSON value, refusing anything else (functions, cycles, non-finite numbers) and oversized values. */
function plainJson(value: unknown, path: string, budget: KeptBudget, depth: number): unknown {
  if (--budget.nodes < 0) throw invalid(`The spec's unknown fields hold more than ${MAX_KEPT_NODES} values.`);
  if (depth > MAX_KEPT_DEPTH) throw invalid(`${path} is nested more than ${MAX_KEPT_DEPTH} levels deep.`);
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalid(`${path} must be a finite number.`);
    return value;
  }
  if (typeof value === "string") {
    if (value.length > MAX_TEXT) throw invalid(`${path} is longer than ${MAX_TEXT} characters.`);
    spendCharacters(value.length, budget);
    return value;
  }
  if (Array.isArray(value)) {
    // `map` skips holes but walks the whole length, so a sparse array must fit the budget by its length.
    if (value.length > budget.nodes) throw invalid(`The spec's unknown fields hold more than ${MAX_KEPT_NODES} values.`);
    return value.map((item, i) => plainJson(item, `${path}[${i}]`, budget, depth + 1));
  }
  const prototype = typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (prototype === Object.prototype || prototype === null) {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value as object)) {
      if (key.length > MAX_NAME) throw invalid(`${path} has a field name longer than ${MAX_NAME} characters.`);
      spendCharacters(key.length, budget);
      Object.defineProperty(copy, key, { value: plainJson((value as Record<string, unknown>)[key], `${path}.${key.slice(0, 40)}`, budget, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return copy;
  }
  throw invalid(`${path} must be plain JSON.`);
}

function spendCharacters(count: number, budget: KeptBudget): void {
  budget.characters -= count;
  if (budget.characters < 0) throw invalid(`The spec's unknown fields hold more than ${MAX_SPEC_LENGTH} characters.`);
}

function invalid(message: string): ChartError {
  return new ChartError("invalid_spec", message);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(`${path} must be an object.`);
  return value as Record<string, unknown>;
}

function own(value: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function text(value: unknown, path: string, max: number): string {
  if (typeof value !== "string") throw invalid(`${path} must be a string.`);
  if (value.length > max) throw invalid(`${path} is longer than ${max} characters.`);
  return value;
}

function bool(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw invalid(`${path} must be true or false.`);
  return value;
}

function integer(value: unknown, path: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw invalid(`${path} must be a whole number from ${min} to ${max}.`);
  return value;
}

function list(value: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw invalid(`${path} must be a list.`);
  if (value.length > max) throw invalid(`${path} has more than ${max} items.`);
  return value;
}

function oneOf<const T extends string>(value: unknown, options: readonly T[], path: string): T {
  if (typeof value === "string" && (options as readonly string[]).includes(value)) return value as T;
  throw invalid(`${path} must be one of ${options.map((option) => `"${option}"`).join(", ")}.`);
}

function axis(value: unknown, path: string, budget: KeptBudget): AxisSpec {
  const raw = record(value, path);
  const result: AxisSpec = {};
  const title = own(raw, "title");
  const scale = own(raw, "scale");
  const zero = own(raw, "zero");
  if (title !== undefined) result.title = text(title, `${path}.title`, MAX_NAME);
  if (scale !== undefined) result.scale = oneOf(scale, ["linear", "log"] as const, `${path}.scale`);
  if (zero !== undefined) result.zero = bool(zero, `${path}.zero`);
  keepUnknown(raw, ["title", "scale", "zero"], result, path, budget);
  return result;
}

function filter(value: unknown, path: string, budget: KeptBudget): FilterSpec {
  const raw = record(value, path);
  const result: FilterSpec = {
    column: text(own(raw, "column"), `${path}.column`, MAX_NAME),
    op: oneOf(own(raw, "op"), ["eq", "ne", "lt", "lte", "gt", "gte", "in", "contains", "present"] as const, `${path}.op`),
  };
  const operand = own(raw, "value");
  keepUnknown(raw, ["column", "op", "value"], result, path, budget);
  if (result.op === "present") return result;
  if (result.op === "in") {
    result.value = list(operand, `${path}.value`, MAX_FILTER_VALUES).map((item, i) => scalar(item, `${path}.value[${i}]`));
  } else {
    result.value = scalar(operand, `${path}.value`);
  }
  return result;
}

function scalar(value: unknown, path: string): string | number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length <= MAX_NAME) return value;
  throw invalid(`${path} must be a number or a string of up to ${MAX_NAME} characters.`);
}

function numberFormat(value: unknown, budget: KeptBudget): NumberFormat {
  const raw = record(value, "spec.format.number");
  const result: NumberFormat = {};
  const style = own(raw, "style");
  const decimals = own(raw, "decimals");
  const currency = own(raw, "currency");
  if (style !== undefined) result.style = oneOf(style, ["auto", "plain", "compact", "percent", "currency"] as const, "spec.format.number.style");
  if (decimals !== undefined) result.decimals = integer(decimals, "spec.format.number.decimals", 0, 6);
  if (currency !== undefined) result.currency = text(currency, "spec.format.number.currency", 4);
  keepUnknown(raw, ["style", "decimals", "currency"], result, "spec.format.number", budget);
  return result;
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function colors(value: unknown): Record<string, string> {
  const raw = record(value, "spec.colors");
  const keys = Object.keys(raw);
  if (keys.length > MAX_COLORS) throw invalid(`spec.colors has more than ${MAX_COLORS} entries.`);
  // A null-prototype record, so series named "constructor" or "__proto__" are plain keys.
  const result: Record<string, string> = Object.create(null);
  for (const key of keys) {
    if (key.length > MAX_NAME) throw invalid(`A spec.colors name is longer than ${MAX_NAME} characters.`);
    const color = raw[key];
    if (typeof color !== "string" || !HEX_COLOR.test(color)) throw invalid(`spec.colors must map series names to colours written #rrggbb.`);
    result[key] = color.toLowerCase();
  }
  return result;
}
