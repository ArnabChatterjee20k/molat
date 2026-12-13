// The table a chart is drawn from: named, typed columns read from rows of text cells. Built from a
// CSV file (readCsv) or from any other grid of cells, such as a table block in a document.

import { ChartError } from "./error.ts";
import {
  type DayOrder,
  type DecimalSeparator,
  isMissingCell,
  type NumberCell,
  parseDateCell,
  parseNumberCell,
  slashDateParts,
} from "./cell-values.ts";

/** What a column holds, inferred from its cells. */
export type ColumnType = "number" | "percent" | "currency" | "date" | "category";

interface ColumnBase {
  name: string;
  /** The cells as written, one per row. */
  cells: readonly string[];
}

/** A column of numbers. Percent values are as written (12% is 12); dates are UTC milliseconds. */
export interface NumericColumn extends ColumnBase {
  type: "number" | "percent" | "currency" | "date";
  /** One value per row; null where the cell is missing. */
  values: readonly (number | null)[];
  /** The currency symbol, for currency columns. */
  unit?: string;
  /** Set when the numbers were read with a decimal comma ("1,5"). */
  decimal?: ",";
  /** Set when slash dates were read day first ("31/01/2024"). */
  dayOrder?: "dmy";
}

/** A column of labels. */
export interface CategoryColumn extends ColumnBase {
  type: "category";
  /** One value per row, trimmed; null where the cell is missing. */
  values: readonly (string | null)[];
}

export type Column = NumericColumn | CategoryColumn;

export interface Table {
  columns: readonly Column[];
  rowCount: number;
  /** Set when the table was read preferring decimal commas ("1,5"), as from a ";" file; writeCsv keeps it. */
  decimal?: ",";
}

/** How rows of cells become a table. */
export interface TableOptions {
  /** Whether the first row names the columns. "auto" (the default) guesses from the cells. */
  header?: boolean | "auto";
  /** The decimal separator for numbers. "auto" (the default) picks per column. */
  decimal?: DecimalSeparator | "auto";
  /** Which separator "auto" prefers when a column reads either way, such as "1,234". */
  preferredDecimal?: DecimalSeparator;
  /** The most cells the table may hold once short rows are padded. */
  maxCells?: number;
}

/** The default cap on a table's cells, padding included. */
export const MAX_TABLE_CELLS = 2_000_000;

/** The longest column name; a chart spec names columns within the same limit. */
export const MAX_COLUMN_NAME_LENGTH = 200;

/** A table from rows of text cells. Short rows are padded with empty cells. */
export function tableFromCells(rows: readonly (readonly string[])[], options: TableOptions = {}): Table {
  if (rows.length === 0) throw new ChartError("empty_table", "The table has no rows.");
  let width = 0;
  for (const row of rows) width = Math.max(width, row.length);
  if (width === 0) throw new ChartError("empty_table", "The table has no columns.");
  const maxCells = options.maxCells ?? MAX_TABLE_CELLS;
  if (width * rows.length > maxCells) {
    throw new ChartError("too_many_cells", `The table needs ${width * rows.length} cells once short rows are padded; the limit is ${maxCells}.`);
  }
  const decimalOption = options.decimal ?? "auto";
  const preferred = options.preferredDecimal ?? ".";

  const header = options.header ?? "auto";
  const columnCells: string[][] = [];
  for (let c = 0; c < width; c++) columnCells.push(rows.map((row) => row[c] ?? ""));

  const bodyColumns = columnCells.map((cells) => inferColumn("", cells.slice(1), decimalOption, preferred));
  const hasHeader = header === "auto" ? looksLikeHeader(columnCells, bodyColumns) : header;
  const names = uniqueNames(hasHeader ? columnCells.map((cells) => cells[0]!) : columnCells.map(() => ""));
  const columns = columnCells.map((cells, c) =>
    hasHeader ? { ...bodyColumns[c]!, name: names[c]! } : inferColumn(names[c]!, cells, decimalOption, preferred),
  );
  const rowCount = hasHeader ? rows.length - 1 : rows.length;
  const readsCommas = decimalOption === "," || (decimalOption === "auto" && preferred === ",");
  return readsCommas ? { columns, rowCount, decimal: "," } : { columns, rowCount };
}

/** A column with its type inferred from its cells. */
export function inferColumn(name: string, cells: readonly string[], decimal: DecimalSeparator | "auto" = "auto", preferred: DecimalSeparator = "."): Column {
  const missing = cells.map((cell) => isMissingCell(cell));
  const first = cells.find((_, i) => !missing[i]);
  if (first !== undefined) {
    // Each pass parses every cell once and stops at the first that does not fit.
    if (parseDateCell(first, "mdy") !== undefined || parseDateCell(first, "dmy") !== undefined) {
      const order = dayOrderOf(cells.filter((_, i) => !missing[i]), preferred === "," ? "dmy" : "mdy");
      const values: (number | null)[] = [];
      let isDate = true;
      for (let i = 0; i < cells.length && isDate; i++) {
        if (missing[i]) values.push(null);
        else {
          const time = parseDateCell(cells[i]!, order);
          if (time === undefined) isDate = false;
          else values.push(time);
        }
      }
      if (isDate) return order === "dmy" ? { name, type: "date", cells, values, dayOrder: "dmy" } : { name, type: "date", cells, values };
    }
    const separators: DecimalSeparator[] = decimal === "auto" ? (preferred === "." ? [".", ","] : [",", "."]) : [decimal];
    for (const separator of separators) {
      const numeric = numericColumn(name, cells, missing, separator);
      if (numeric) return separator === "," ? { ...numeric, decimal: "," } : numeric;
    }
  }
  return { name, type: "category", cells, values: cells.map((cell, i) => (missing[i] ? null : cell.trim())) };
}

function numericColumn(name: string, cells: readonly string[], missing: readonly boolean[], decimal: DecimalSeparator): NumericColumn | undefined {
  let kind: NumberCell["kind"] = "number";
  let unit: string | undefined;
  let plain = 0;
  const values: (number | null)[] = [];
  for (let i = 0; i < cells.length; i++) {
    if (missing[i]) {
      values.push(null);
      continue;
    }
    const parsed = parseNumberCell(cells[i]!, decimal);
    if (!parsed) return undefined;
    values.push(parsed.value);
    if (parsed.kind === "number") {
      plain++;
      continue;
    }
    if (parsed.kind === "percent" ? kind === "currency" : kind === "percent") return undefined;
    if (parsed.kind === "currency") {
      if (unit !== undefined && unit !== parsed.unit) return undefined;
      unit = parsed.unit;
    }
    kind = parsed.kind;
  }
  // A percent column must be all percents; a currency column may hold bare zeros and amounts.
  if (kind === "percent" && plain > 0) return undefined;
  return unit === undefined ? { name, type: kind, cells, values } : { name, type: kind, cells, values, unit };
}

/** The day order of slash dates; ambiguous dates take the fallback, or day first when written with dots. */
function dayOrderOf(cells: readonly string[], fallback: DayOrder): DayOrder {
  let dotted = false;
  for (const cell of cells) {
    const parts = slashDateParts(cell);
    if (!parts) continue;
    if (parts[0] > 12) return "dmy";
    if (parts[1] > 12) return "mdy";
    dotted ||= cell.includes(".");
  }
  return dotted ? "dmy" : fallback;
}

/**
 * Whether the first row names the columns: it does when a typed column's first cell is not of that
 * type, when every column is text, or when the typed columns are headed by distinct years ("2023").
 */
function looksLikeHeader(columnCells: readonly string[][], bodyColumns: readonly Column[]): boolean {
  if (columnCells[0]!.length === 1) return true;
  // A blank top-left corner is common above a column of row labels, so blank cells don't count.
  const firsts = columnCells.map((cells) => cells[0]!);
  const named = firsts.filter((cell) => !isMissingCell(cell)).map((cell) => cell.trim());
  if (named.length === 0) return false;
  const typed = bodyColumns
    .map((column, c) => ({ column, first: firsts[c]! }))
    .filter(({ column, first }) => column.type !== "category" && !isMissingCell(first));
  if (typed.length === 0) return new Set(named).size === named.length;
  const mismatched = typed.some(({ column, first }) => inferColumn("", [first], "auto").type !== column.type && !sameNumericFamily(column, first));
  if (mismatched) return true;
  // Distinct years over value columns, beside a label column ("Country,2022,2023"), name them,
  // unless every value column holds years too: then the first row reads as data.
  const areYears = typed.every(({ first }) => /^\s*(?:19|20)\d{2}\s*$/.test(first));
  const hasLabels = bodyColumns.some((column) => column.type === "category");
  const areAllYearColumns = typed.every(({ column }) => holdsYears(column));
  return areYears && hasLabels && !areAllYearColumns && new Set(typed.map(({ first }) => first.trim())).size === typed.length;
}

function holdsYears(column: Column): boolean {
  return column.type === "number" && column.values.every((value) => value == null || (Number.isInteger(value) && value >= 1900 && value <= 2099));
}

/** Whether a lone first cell reads as the column's kind, allowing "0" atop a currency column. */
function sameNumericFamily(column: Column, first: string): boolean {
  return column.type === "currency" && parseNumberCell(first, ".")?.kind === "number";
}

function uniqueNames(raw: readonly string[]): string[] {
  const used = new Set<string>();
  const nextSuffix = new Map<string, number>();
  return raw.map((cell, index) => {
    let base = cell.trim().slice(0, MAX_COLUMN_NAME_LENGTH);
    if (base === "") base = `Column ${index + 1}`;
    let name = base;
    let n = nextSuffix.get(base) ?? 2;
    // The suffix replaces the end of a long name, so the result stays within the limit.
    while (used.has(name)) {
      const suffix = ` (${n++})`;
      name = `${base.slice(0, MAX_COLUMN_NAME_LENGTH - suffix.length)}${suffix}`;
    }
    nextSuffix.set(base, n);
    used.add(name);
    return name;
  });
}

/** The column with this name, or undefined. */
export function findColumn(table: Table, name: string): Column | undefined {
  return table.columns.find((column) => column.name === name);
}
