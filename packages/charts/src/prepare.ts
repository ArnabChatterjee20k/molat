// From a table and a spec to the values a chart draws: filtered rows, grouped by x and series,
// aggregated, sorted and capped. Series keep their colour slot from the unfiltered table, so a
// filter never repaints the series that remain.

import { parseDateCell, parseNumberCell } from "./cell-values.ts";
import { ChartError } from "./error.ts";
import type { ValueKind } from "./format.ts";
import type { Aggregate, ChartSpec, DateFormat, FilterSpec } from "./spec.ts";
import type { Column, NumericColumn, Table } from "./table.ts";

/** The palette slot of the folded rest, drawn in the muted colour. */
export const OTHER_SLOT = -1;

/** A name for the folded rest that no name in the data reads as, whatever its case or outer spaces: "Other", else "All others", else "All others 2" and up. */
export function nameOfFoldedRest(names: Iterable<string>): string {
  const taken = new Set<string>();
  for (const name of names) taken.add(name.trim().toLowerCase());
  if (!taken.has("other")) return "Other";
  let name = "All others";
  for (let i = 2; taken.has(name.toLowerCase()); i++) name = `All others ${i}`;
  return name;
}

export interface Category {
  /** The x value: a number for numeric and date columns, else the label text. */
  value: number | string;
  /** Set on the category the rest are folded into, whatever it is named. */
  isFoldedRest?: true;
}

export interface Series {
  name: string;
  /** Index into the categorical palette, or OTHER_SLOT. */
  slot: number;
  /** One value per category; null where no row had one. */
  values: (number | null)[];
  /** For series split from a column: 1 where the series has a row at that category, even one without a value. */
  hasRowAt?: Uint8Array;
  /** 1 where the aggregate was too large for a number (a sum past about 1.8e308); the value there is null. */
  tooLargeAt?: Uint8Array;
}

/** Values grouped by x: what bars, lines, areas, slices and heatmap cells draw. */
export interface GroupedData {
  x: Column;
  xKind: ValueKind;
  valueKind: ValueKind;
  /** The value column names, for titles and tooltips. */
  valueName: string;
  categories: Category[];
  series: Series[];
  /** Categories left out because the chart has room for fewer. */
  omittedCategories: number;
  /** With foldCategories: categories at or below zero, left out of "Other" since they are no part of a whole. */
  nonPositiveFolded: number;
  /** Values too large for a number, left out of the drawing. */
  tooLarge: number;
}

export interface PlotPoint {
  x: number;
  y: number;
  size?: number;
  row: number;
}

export interface PointSeries {
  name: string;
  slot: number;
  points: PlotPoint[];
}

/** One point per row: what scatter and bubble charts draw. */
export interface PointData {
  x: NumericColumn;
  y: NumericColumn;
  size?: NumericColumn;
  series: PointSeries[];
}

/** The column with this name, or a ChartError naming what the spec asked for. */
export function requireColumn(columns: ReadonlyMap<string, Column>, name: string | undefined, role: string): Column {
  if (name === undefined) throw new ChartError("invalid_spec", `This chart needs a ${role} column.`);
  const column = columns.get(name);
  if (!column) throw new ChartError("unknown_column", `The table has no column named "${name.slice(0, 80)}" (${role}).`);
  return column;
}

/** The column, which must hold numbers (or dates, when allowed). */
export function requireNumeric(columns: ReadonlyMap<string, Column>, name: string | undefined, role: string, allowDates = false): NumericColumn {
  const column = requireColumn(columns, name, role);
  if (column.type === "category" || (column.type === "date" && !allowDates)) {
    throw new ChartError("wrong_column_type", `The ${role} column "${column.name.slice(0, 80)}" holds ${column.type === "date" ? "dates" : "text"}; it needs numbers.`);
  }
  return column;
}

export function columnsByName(table: Table): Map<string, Column> {
  return new Map(table.columns.map((column) => [column.name, column]));
}

const kinds = new WeakMap<Column, ValueKind>();

/** How a column's values read. Remembered per column, since it scans every value. */
export function kindOf(column: Column): ValueKind {
  let kind = kinds.get(column);
  if (!kind) {
    kind = kindFromValues(column);
    kinds.set(column, kind);
  }
  return kind;
}

function kindFromValues(column: Column): ValueKind {
  if (column.type === "category") return { type: "category" };
  const kind: ValueKind = { type: column.type };
  if (column.unit !== undefined) kind.unit = column.unit;
  if (column.type === "date") kind.dateFormat = dateFormatOf(column.values);
  if (column.type === "number") {
    const present = column.values.filter((value) => value !== null);
    kind.isYearLike = present.length > 0 && present.every((value) => Number.isInteger(value) && value >= 1000 && value <= 2999);
  }
  return kind;
}

/** "YYYY" when every date is a 1 January, "MMM YYYY" when every one is a month start, and so on. */
function dateFormatOf(values: readonly (number | null)[]): DateFormat {
  let isYearStart = true;
  let isMonthStart = true;
  let isMidnight = true;
  for (const value of values) {
    if (value == null) continue;
    const date = new Date(value);
    if (value % 86_400_000 !== 0) isMidnight = false;
    if (date.getUTCDate() !== 1 || !isMidnight) isMonthStart = false;
    if (date.getUTCMonth() !== 0 || !isMonthStart) isYearStart = false;
    if (!isMidnight) break;
  }
  return isYearStart ? "YYYY" : isMonthStart ? "MMM YYYY" : isMidnight ? "YYYY-MM-DD" : "YYYY-MM-DD HH:mm";
}

/** The indexes of the rows that pass every filter. */
export function selectRows(table: Table, columns: ReadonlyMap<string, Column>, filters: readonly FilterSpec[] = []): number[] {
  const tests = filters.map((filter) => rowTest(requireColumn(columns, filter.column, "filter"), filter));
  const rows: number[] = [];
  for (let r = 0; r < table.rowCount; r++) if (tests.every((test) => test(r))) rows.push(r);
  return rows;
}

function rowTest(column: Column, filter: FilterSpec): (row: number) => boolean {
  if (filter.op === "present") return (row) => column.values[row] != null;
  if (column.type === "category") {
    const values = column.values;
    const operands = (Array.isArray(filter.value) ? filter.value : [filter.value ?? ""]).map((value) => String(value));
    const operand = operands[0]!;
    const lowered = operand.toLowerCase();
    return (row) => {
      const value = values[row];
      if (value == null) return filter.op === "ne";
      switch (filter.op) {
        case "eq": return value === operand;
        case "ne": return value !== operand;
        case "in": return operands.includes(value);
        case "contains": return value.toLowerCase().includes(lowered);
        case "lt": return value < operand;
        case "lte": return value <= operand;
        case "gt": return value > operand;
        default: return value >= operand;
      }
    };
  }
  const values = column.values;
  const toNumber = (operand: string | number): number => {
    if (typeof operand === "number") return operand;
    // Read the operand the way the column's own cells were read.
    // Read as the column's own cells were; an operand only the other separator reads, such as "2.5"
    // on a column of decimal commas, is read that way.
    const decimal = column.decimal ?? ".";
    const parsed =
      column.type === "date"
        ? parseDateCell(operand, column.dayOrder ?? "mdy")
        : (parseNumberCell(operand, decimal) ?? parseNumberCell(operand, decimal === "," ? "." : ","))?.value;
    if (parsed === undefined) throw new ChartError("invalid_spec", `The filter on "${column.name.slice(0, 80)}" compares it with "${operand.slice(0, 80)}", which is not a ${column.type === "date" ? "date" : "number"}.`);
    return parsed;
  };
  if (filter.op === "contains") {
    const needle = String(filter.value ?? "").toLowerCase();
    return (row) => (column.cells[row] ?? "").toLowerCase().includes(needle);
  }
  const operands = (Array.isArray(filter.value) ? filter.value : [filter.value ?? 0]).map(toNumber);
  const operand = operands[0]!;
  return (row) => {
    const value = values[row];
    if (value == null) return filter.op === "ne";
    switch (filter.op) {
      case "eq": return value === operand;
      case "ne": return value !== operand;
      case "in": return operands.includes(value);
      case "lt": return value < operand;
      case "lte": return value <= operand;
      case "gt": return value > operand;
      default: return value >= operand;
    }
  };
}

/** The text a series or category key reads as. */
function keyText(column: Column, row: number): string | null {
  if (column.values[row] == null) return null;
  return column.type === "category" ? (column.values[row] as string) : (column.cells[row] ?? "").trim();
}

interface GroupOptions {
  /** Series past this many fold into "Other". */
  maxSeries: number;
  /** Categories past this many are left out (after sorting), or folded into "Other" with foldCategories. */
  maxCategories: number;
  foldCategories?: boolean;
  /** Use only the first y column, even when the spec names more. */
  singleValue?: boolean;
}

/** Values grouped by x (and series), aggregated, sorted and capped. */
export function groupRows(table: Table, spec: ChartSpec, options: GroupOptions): GroupedData {
  const columns = columnsByName(table);
  const x = requireColumn(columns, spec.x, "x");
  const aggregate: Aggregate = spec.aggregate ?? "sum";
  const yNames = options.singleValue ? (spec.y ?? []).slice(0, 1) : (spec.y ?? []);
  const yColumns = yNames.map((name) => requireNumeric(columns, name, "y"));
  if (yColumns.length === 0 && aggregate !== "count") throw new ChartError("invalid_spec", "This chart needs a y column, or aggregate \"count\".");
  const splitBy = spec.series === undefined ? undefined : requireColumn(columns, spec.series, "series");

  // Series and their palette slots, from the unfiltered table.
  type SeriesSource = { name: string; slot: number; y: NumericColumn | undefined; key: string | undefined };
  const sources: SeriesSource[] = [];
  const keyIndex = new Map<string, number>();
  if (splitBy) {
    const keys: string[] = [];
    const seen = new Set<string>();
    for (let r = 0; r < table.rowCount; r++) {
      const key = keyText(splitBy, r) ?? "(blank)";
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    }
    const kept = keys.length > options.maxSeries ? keys.slice(0, options.maxSeries - 1) : keys;
    kept.forEach((key, i) => {
      keyIndex.set(key, i);
      sources.push({ name: key, slot: i, y: yColumns[0], key });
    });
    if (kept.length < keys.length) sources.push({ name: nameOfFoldedRest(keys), slot: OTHER_SLOT, y: yColumns[0], key: undefined });
  } else if (yColumns.length === 0) {
    sources.push({ name: "Count", slot: 0, y: undefined, key: undefined });
  } else {
    for (const [i, y] of yColumns.slice(0, options.maxSeries).entries()) sources.push({ name: y.name, slot: i, y, key: undefined });
  }

  // Which category each kept row belongs to. Numbers and dates group by walking the rows in x
  // order, which keeps 100k distinct x values cheap; labels group by first appearance.
  const rows = selectRows(table, columns, spec.filter).filter((row) => x.values[row] != null);
  const categories: Category[] = [];
  const rowCategory = new Int32Array(rows.length);
  if (aggregate === "none") {
    rows.forEach((row, i) => {
      rowCategory[i] = categories.length;
      categories.push({ value: x.values[row]! });
    });
  } else if (x.type !== "category") {
    const values = x.values;
    let isAscending = true;
    for (let i = 1; i < rows.length && isAscending; i++) isAscending = values[rows[i - 1]!]! <= values[rows[i]!]!;
    if (!isAscending) rows.sort((a, b) => values[a]! - values[b]! || a - b);
    let previous = Number.NaN;
    rows.forEach((row, i) => {
      const value = values[row]!;
      if (value !== previous) {
        categories.push({ value });
        previous = value;
      }
      rowCategory[i] = categories.length - 1;
    });
  } else {
    const index = new Map<string, number>();
    rows.forEach((row, i) => {
      const value = x.values[row] as string;
      let c = index.get(value);
      if (c === undefined) {
        c = categories.length;
        index.set(value, c);
        categories.push({ value });
      }
      rowCategory[i] = c;
    });
  }
  const rowSeries = new Int32Array(rows.length);
  if (splitBy) {
    const otherIndex = sources.length - 1;
    rows.forEach((row, i) => {
      rowSeries[i] = keyIndex.get(keyText(splitBy, row) ?? "(blank)") ?? otherIndex;
    });
  }

  /** Aggregated values for each series, for the categories `target` maps to 0..count-1 (others are -1). */
  const aggregateInto = (target: Int32Array | null, count: number): (number | null)[][] => {
    const width = sources.length;
    const sums = new Float64Array(width * count);
    const counts = new Float64Array(width * count);
    const extremes = aggregate === "min" || aggregate === "max" ? new Float64Array(width * count).fill(aggregate === "min" ? Infinity : -Infinity) : null;
    const add = (s: number, slot: number, value: number | null) => {
      if (value == null && aggregate !== "count") return;
      const at = s * count + slot;
      sums[at]! += value ?? 0;
      counts[at]!++;
      if (extremes && value != null && (aggregate === "min" ? value < extremes[at]! : value > extremes[at]!)) extremes[at] = value;
    };
    for (let i = 0; i < rows.length; i++) {
      const slot = target ? target[rowCategory[i]!]! : rowCategory[i]!;
      if (slot < 0) continue;
      const row = rows[i]!;
      if (splitBy) {
        const s = rowSeries[i]!;
        add(s, slot, sources[s]!.y ? sources[s]!.y!.values[row]! : null);
      } else {
        for (let s = 0; s < width; s++) add(s, slot, sources[s]!.y ? sources[s]!.y!.values[row]! : null);
      }
    }
    return sources.map((_, s) => {
      const values: (number | null)[] = new Array(count);
      for (let c = 0; c < count; c++) {
        const at = s * count + c;
        const n = counts[at]!;
        if (n === 0) values[c] = aggregate === "count" ? 0 : null;
        else if (aggregate === "count") values[c] = n;
        else if (aggregate === "mean") values[c] = sums[at]! / n;
        else if (extremes) values[c] = extremes[at]!;
        else values[c] = sums[at]!;
      }
      return values;
    });
  };

  // Sort categories. Sorting by y, or folding the rest into "Other", needs every category's values;
  // otherwise only the categories that are kept are aggregated.
  const sort = spec.sort ?? (x.type === "category" ? undefined : { by: "x" as const, order: "asc" as const });
  const needsAll = sort?.by === "y" || options.foldCategories === true;
  const all = needsAll ? aggregateInto(null, categories.length) : null;
  let order = categories.map((_, c) => c);
  if (sort) {
    const direction = sort.order === "desc" ? -1 : 1;
    const totals = sort.by === "y" ? categories.map((_, c) => all!.reduce((sum, values) => sum + (values[c] ?? 0), 0)) : [];
    const compare = (a: number, b: number) => {
      const left = sort.by === "y" ? totals[a]! : categories[a]!.value;
      const right = sort.by === "y" ? totals[b]! : categories[b]!.value;
      return (left < right ? -1 : left > right ? 1 : 0) * direction || a - b;
    };
    let isSorted = true;
    for (let i = 1; i < order.length && isSorted; i++) isSorted = compare(i - 1, i) < 0;
    if (!isSorted) order = order.sort(compare);
  }
  let kept = order;
  let folded: number[] = [];
  if (order.length > options.maxCategories) {
    const room = options.foldCategories ? options.maxCategories - 1 : options.maxCategories;
    kept = order.slice(0, room);
    folded = order.slice(room);
  }
  const omittedCategories = options.foldCategories ? 0 : folded.length;
  let nonPositiveFolded = 0;
  if (options.foldCategories && folded.length > 0) {
    const total = (c: number) => all!.reduce((sum, values) => sum + (values[c] ?? 0), 0);
    const hasValue = (c: number) => all!.some((values) => values[c] != null);
    nonPositiveFolded = folded.filter((c) => hasValue(c) && total(c) <= 0).length;
    folded = folded.filter((c) => total(c) > 0);
  }
  const isFolding = options.foldCategories === true && folded.length > 0;
  const finalCategories = kept.map((c) => categories[c]!);
  if (isFolding) finalCategories.push({ value: nameOfFoldedRest(categories.map((category) => String(category.value))), isFoldedRest: true });
  // "Other" aggregates the rows of every folded category, so a mean stays a mean.
  const target = new Int32Array(categories.length).fill(-1);
  kept.forEach((c, i) => {
    target[c] = i;
  });
  if (isFolding) for (const c of folded) target[c] = kept.length;
  const slots = kept.length + (isFolding ? 1 : 0);
  const keptValues = all && !isFolding ? all.map((values) => kept.map((c) => values[c]!)) : aggregateInto(target, slots);
  let hasRowAt: Uint8Array[] | null = null;
  if (splitBy) {
    hasRowAt = sources.map(() => new Uint8Array(slots));
    for (let i = 0; i < rows.length; i++) {
      const slot = target[rowCategory[i]!]!;
      if (slot >= 0) hasRowAt[rowSeries[i]!]![slot] = 1;
    }
  }
  // A sum can pass the largest number: such values become null, marked so the table can say so.
  let tooLarge = 0;
  const finalSeries: Series[] = sources.map((source, s) => {
    const values = keptValues[s]!;
    let tooLargeAt: Uint8Array | null = null;
    values.forEach((value, c) => {
      if (value == null || Number.isFinite(value)) return;
      (tooLargeAt ??= new Uint8Array(values.length))[c] = 1;
      values[c] = null;
      tooLarge++;
    });
    const series: Series = { name: source.name, slot: source.slot, values };
    if (hasRowAt) series.hasRowAt = hasRowAt[s]!;
    if (tooLargeAt) series.tooLargeAt = tooLargeAt;
    return series;
  });

  const first = yColumns[0];
  return {
    x,
    xKind: kindOf(x),
    valueKind: first && aggregate !== "count" ? kindOf(first) : { type: "number" },
    valueName: yColumns.length === 0 ? "Count" : splitBy || yColumns.length === 1 ? first!.name : yColumns.map((column) => column.name).join(", "),
    categories: finalCategories,
    series: finalSeries,
    omittedCategories,
    nonPositiveFolded,
    tooLarge,
  };
}

/**
 * One point per row, split into series. At most `maxNamed` series keep their name; rows of the
 * rest go to "Other". Rows missing x or y are left out.
 */
export function pointRows(table: Table, spec: ChartSpec, maxNamed: number): PointData {
  const columns = columnsByName(table);
  const x = requireNumeric(columns, spec.x, "x", true);
  const y = requireNumeric(columns, spec.y?.[0], "y");
  const size = spec.size === undefined ? undefined : requireNumeric(columns, spec.size, "size");
  const splitBy = spec.series === undefined ? undefined : requireColumn(columns, spec.series, "series");
  const keys: string[] = [];
  const keyIndex = new Map<string, number>();
  if (splitBy) {
    for (let r = 0; r < table.rowCount; r++) {
      const key = keyText(splitBy, r) ?? "(blank)";
      if (!keyIndex.has(key)) {
        keyIndex.set(key, keys.length);
        keys.push(key);
      }
    }
  }
  const named = keys.slice(0, maxNamed);
  const series: PointSeries[] = splitBy ? named.map((name, i) => ({ name, slot: i, points: [] })) : [{ name: y.name, slot: 0, points: [] }];
  if (named.length < keys.length) series.push({ name: nameOfFoldedRest(keys), slot: OTHER_SLOT, points: [] });
  for (const row of selectRows(table, columns, spec.filter)) {
    const xValue = x.values[row];
    const yValue = y.values[row];
    if (xValue == null || yValue == null) continue;
    const point: PlotPoint = { x: xValue, y: yValue, row };
    if (size) {
      const sizeValue = size.values[row];
      if (sizeValue == null || sizeValue < 0) continue;
      point.size = sizeValue;
    }
    const s = splitBy ? Math.min(keyIndex.get(keyText(splitBy, row) ?? "(blank)")!, series.length - 1) : 0;
    series[s]!.points.push(point);
  }
  return size ? { x, y, size, series } : { x, y, series };
}
