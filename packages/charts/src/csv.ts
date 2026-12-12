// CSV and TSV reading and writing (RFC 4180 quoting). The reader takes text from anyone: it runs in
// one forward pass, stops at the first limit it passes, and throws only ChartError. Cells are text;
// nothing is ever evaluated, and the writer escapes cells a spreadsheet would run as a formula.

import { ChartError } from "./error.ts";
import { type Table, type TableOptions, tableFromCells } from "./table.ts";

/** The separators the reader recognises. */
export type CsvDelimiter = "," | ";" | "\t" | "|";

/** Caps on what one CSV file may hold. */
export interface CsvLimits {
  /** Characters of text. */
  maxLength: number;
  maxRows: number;
  maxColumns: number;
  /** Rows times columns. */
  maxCells: number;
  /** Characters in one cell. */
  maxCellLength: number;
}

/**
 * Caps for reading on a page's main thread: a pasted or dropped file stays under a second or so.
 * Reading in a worker or on a server can opt into LARGE_CSV_LIMITS.
 */
export const DEFAULT_CSV_LIMITS: Readonly<CsvLimits> = Object.freeze({
  maxLength: 5_000_000,
  maxRows: 500_000,
  maxColumns: 1_000,
  maxCells: 2_000_000,
  maxCellLength: 32_767,
});

/** Higher caps for reading off the main thread, where a large file can take several seconds. */
export const LARGE_CSV_LIMITS: Readonly<CsvLimits> = Object.freeze({
  maxLength: 20_000_000,
  maxRows: 1_000_000,
  maxColumns: 1_000,
  maxCells: 10_000_000,
  maxCellLength: 32_767,
});

export interface CsvReadOptions extends TableOptions {
  /** The separator; sniffed from the first lines when left out. */
  delimiter?: CsvDelimiter;
  limits?: Partial<CsvLimits>;
}

const DELIMITERS: readonly CsvDelimiter[] = [",", ";", "\t", "|"];
const SNIFF_LENGTH = 65_536;
const SNIFF_LINES = 50;
const QUOTE = 34; // "
const CR = 13;
const LF = 10;

/** A table from CSV or TSV text. Throws ChartError when the text is malformed or too large. */
export function readCsv(text: string, options: CsvReadOptions = {}): Table {
  const delimiter = options.delimiter ?? sniffDelimiter(stripBom(text));
  const rows = readCsvRows(text, { ...options, delimiter });
  const maxCells = options.limits?.maxCells ?? DEFAULT_CSV_LIMITS.maxCells;
  return tableFromCells(rows, { ...options, maxCells, preferredDecimal: options.preferredDecimal ?? (delimiter === ";" ? "," : ".") });
}

/** The rows of cells in CSV or TSV text, unchanged except for formula escapes the writer added. */
export function readCsvRows(text: string, options: { delimiter?: CsvDelimiter; limits?: Partial<CsvLimits> } = {}): string[][] {
  const limits = { ...DEFAULT_CSV_LIMITS, ...options.limits };
  if (text.length > limits.maxLength) {
    throw new ChartError("input_too_large", `The CSV is ${text.length} characters; the limit is ${limits.maxLength}.`);
  }
  let source = stripBom(text);
  const named = SEPARATOR_LINE.exec(source);
  if (named) source = source.slice(named[0].length);
  const delimiter = (options.delimiter ?? (named?.[1] as CsvDelimiter | undefined) ?? sniffDelimiter(source)).charCodeAt(0);
  const rows: string[][] = [];
  let row: string[] = [];
  let cells = 0;
  let i = 0;
  const end = source.length;

  const pushCell = (cell: string) => {
    if (cell.length > limits.maxCellLength) {
      throw new ChartError("cell_too_large", `Row ${rows.length + 1} has a cell of ${cell.length} characters; the limit is ${limits.maxCellLength}.`);
    }
    if (row.length >= limits.maxColumns) {
      throw new ChartError("too_many_columns", `Row ${rows.length + 1} has more than ${limits.maxColumns} columns.`);
    }
    if (++cells > limits.maxCells) throw new ChartError("too_many_cells", `The CSV has more than ${limits.maxCells} cells.`);
    row.push(unescapeFormula(cell));
  };
  const pushRow = () => {
    // A blank line is skipped; a line of empty cells ("," or a quoted "") is kept.
    if (row.length === 1 && row[0] === "" && !lastCellQuoted) {
      row = [];
      cells--;
      return;
    }
    if (rows.length >= limits.maxRows) throw new ChartError("too_many_rows", `The CSV has more than ${limits.maxRows} rows.`);
    rows.push(row);
    row = [];
  };

  let lastCellQuoted = false;
  while (i <= end) {
    let cell: string;
    lastCellQuoted = false;
    if (i < end && source.charCodeAt(i) === QUOTE) {
      // Quoted cell: runs to the next lone quote; "" stands for one quote.
      let value = "";
      let from = i + 1;
      for (;;) {
        const close = source.indexOf('"', from);
        if (close === -1) throw new ChartError("unclosed_quote", `A quoted cell in row ${rows.length + 1} has no closing quote.`);
        value += source.slice(from, close);
        if (value.length > limits.maxCellLength) {
          throw new ChartError("cell_too_large", `Row ${rows.length + 1} has a cell longer than ${limits.maxCellLength} characters.`);
        }
        if (source.charCodeAt(close + 1) === QUOTE) {
          value += '"';
          from = close + 2;
          continue;
        }
        i = close + 1;
        break;
      }
      // Text between the closing quote and the next separator is kept, as spreadsheets do.
      const rest = i;
      while (i < end && !isBoundary(source.charCodeAt(i), delimiter)) i++;
      cell = rest === i ? value : value + source.slice(rest, i);
      lastCellQuoted = true;
    } else {
      const start = i;
      while (i < end && !isBoundary(source.charCodeAt(i), delimiter)) i++;
      cell = source.slice(start, i);
    }
    pushCell(cell);
    if (i >= end) {
      pushRow();
      break;
    }
    const code = source.charCodeAt(i);
    if (code === delimiter) {
      i++;
      if (i === end) {
        pushCell("");
        pushRow();
        break;
      }
      continue;
    }
    // Line break: \r\n, \n or a lone \r.
    i += code === CR && source.charCodeAt(i + 1) === LF ? 2 : 1;
    pushRow();
    if (i === end) break;
  }
  return rows;
}

function isBoundary(code: number, delimiter: number): boolean {
  return code === delimiter || code === LF || code === CR;
}

/** Excel's first line naming the delimiter ("sep=;"), which a one-column table needs to keep it. */
const SEPARATOR_LINE = /^sep=([,;\t|])(?:\r\n?|\n)/;

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * The separator the text most likely uses: the candidate whose count per line, outside quotes, is
 * the same on the most of the first lines. Comma when none appears.
 */
export function sniffDelimiter(text: string): CsvDelimiter {
  const named = SEPARATOR_LINE.exec(text);
  if (named) return named[1] as CsvDelimiter;
  const sample = text.length > SNIFF_LENGTH ? text.slice(0, SNIFF_LENGTH) : text;
  const counts = DELIMITERS.map(() => [] as number[]);
  let line = DELIMITERS.map(() => 0);
  let quoted = false;
  for (let i = 0; i < sample.length && counts[0]!.length < SNIFF_LINES; i++) {
    const code = sample.charCodeAt(i);
    if (code === QUOTE) quoted = !quoted;
    else if (quoted) continue;
    else if (code === LF || code === CR) {
      if (code === CR && sample.charCodeAt(i + 1) === LF) i++;
      line.forEach((count, d) => counts[d]!.push(count));
      line = DELIMITERS.map(() => 0);
    } else {
      const d = DELIMITERS.findIndex((delimiter) => delimiter.charCodeAt(0) === code);
      if (d !== -1) line[d]!++;
    }
  }
  if (line.some((count) => count > 0)) line.forEach((count, d) => counts[d]!.push(count));
  let best: CsvDelimiter = ",";
  let bestScore = 0;
  DELIMITERS.forEach((delimiter, d) => {
    const perLine = counts[d]!;
    const frequency = new Map<number, number>();
    for (const count of perLine) if (count > 0) frequency.set(count, (frequency.get(count) ?? 0) + 1);
    for (const [count, lines] of frequency) {
      // Most lines agreeing wins; among equals, more separators per line.
      const score = lines * 1_000 + Math.min(count, 999);
      if (score > bestScore) {
        bestScore = score;
        best = delimiter;
      }
    }
  });
  return best;
}

// A spreadsheet runs a cell as a formula when it starts with one of these.
// Fullwidth = + - @ count too: some spreadsheets fold them to their ASCII forms.
const FORMULA_START = /^'*[=+\-@\t\r\uFF1D\uFF0B\uFF0D\uFF20]/;
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:[.,]\d+)*|[.,]\d+)(?:[eE][+-]?\d+)?%?$/;

/** Whether the writer puts a quote mark before the cell so a spreadsheet shows it as text. */
function needsFormulaEscape(cell: string): boolean {
  return FORMULA_START.test(cell) && !(cell.length <= 64 && PLAIN_NUMBER.test(cell));
}

/** Undoes the writer's formula escape: '=SUM(A1) reads back as =SUM(A1). */
function unescapeFormula(cell: string): string {
  return cell.charCodeAt(0) === 39 && needsFormulaEscape(cell.slice(1)) ? cell.slice(1) : cell;
}

export interface CsvWriteOptions {
  delimiter?: CsvDelimiter;
  /** Line ending; RFC 4180 uses CRLF. */
  newline?: "\r\n" | "\n";
}

/**
 * CSV text for a table: a header row of column names, then one line per row. A table with decimal
 * commas is written with semicolons, so readCsv reads its numbers the same way again.
 */
export function writeCsv(table: Table, options: CsvWriteOptions = {}): string {
  const delimiter = options.delimiter ?? (table.decimal === "," ? ";" : ",");
  const rows: string[][] = [table.columns.map((column) => column.name)];
  for (let r = 0; r < table.rowCount; r++) rows.push(table.columns.map((column) => column.cells[r] ?? ""));
  const text = writeCsvRows(rows, { ...options, delimiter });
  // One column holds no delimiter to sniff, so name it, as Excel does.
  return delimiter !== "," && table.columns.length === 1 ? `sep=${delimiter}${options.newline ?? "\r\n"}${text}` : text;
}

/**
 * CSV text for rows of cells. Cells holding a separator, quote or line break are quoted, and cells a
 * spreadsheet would run as a formula get a leading apostrophe; readCsv removes it again.
 */
export function writeCsvRows(rows: readonly (readonly string[])[], options: CsvWriteOptions = {}): string {
  const delimiter = options.delimiter ?? ",";
  const newline = options.newline ?? "\r\n";
  const lines = rows.map((row) => {
    if (row.length === 1 && row[0] === "") return '""';
    return row.map((cell) => writeCell(cell)).join(delimiter);
  });
  return lines.join(newline) + newline;
}

function writeCell(cell: string): string {
  // FORMULA_START allows leading apostrophes, so '=x is written ''=x and reads back unchanged.
  const text = needsFormulaEscape(cell) ? `'${cell}` : cell;
  // Quote any candidate separator too, so sniffing the written text finds the one in use.
  return /[",;\t|\r\n]/.test(text) || text.charCodeAt(0) === 0xfeff ? `"${text.replaceAll('"', '""')}"` : text;
}
