// A chart block's live source: a table block of the same document, read again whenever that table
// changes, or a CSV at a URL, which a server fetches and stores in the block. Nothing here touches the
// DOM or the network; the editor element shows the result.

import type { Block, Doc, JsonValue } from "@molat/engine";
import { parseDataUrl } from "./data-file.ts";
import { ChartError } from "./error.ts";
import { findTableBlock, readTableBlockCells } from "./table-block.ts";
import { type Column, MAX_COLUMN_NAME_LENGTH, type Table, tableFromCells } from "./table.ts";

/** Most columns a source may choose. */
export const MAX_SOURCE_COLUMNS = 64;

/** Longest table block id a source may name. */
const MAX_SOURCE_ID_LENGTH = 200;

/** Shortest time between two fetches of a URL source, in minutes. */
export const MIN_REFRESH_MINUTES = 5;
/** Longest time a URL source may ask for between two fetches: a week. */
export const MAX_REFRESH_MINUTES = 10_080;
/** Time between two fetches of a URL source that names none. */
export const DEFAULT_REFRESH_MINUTES = 60;

/** A table block of the same document, its first row naming the columns. */
export interface ChartTableSource {
  /** The id of the table block. */
  readonly tableId: string;
  /** The header names of the columns to draw, in this order. All columns when left out. */
  readonly columns?: readonly string[];
}

/**
 * CSV at an http(s) address, its first row naming the columns. A server that supports it fetches the address and keeps
 * what it read in the block's `csv`, so readers and writers of the document never fetch.
 */
export interface ChartUrlSource {
  readonly url: string;
  /** How often the server fetches it again while the document is open. DEFAULT_REFRESH_MINUTES when left out. */
  readonly refreshMinutes?: number;
}

/** Where a chart draws its data from. */
export type ChartSource = ChartTableSource | ChartUrlSource;

/** Whether a source is an address, not a table of the document. */
export function isChartUrlSource(source: ChartSource): source is ChartUrlSource {
  return "url" in source;
}

/** What reading a chart's source gave: the table as it is now, or why the chart keeps showing its last data. */
export type ChartSourceState =
  | { readonly status: "ok"; readonly table: Table }
  /** The table block is gone (deleted, or its id now names another kind of block). */
  | { readonly status: "missing"; readonly message: string }
  /** The table is there but cannot be drawn from: too large, malformed, or a chosen column is not in its header. */
  | { readonly status: "invalid"; readonly message: string };

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The source an attr holds, checked; throws ChartError("invalid_spec") for anything else. A column listed twice is accepted: documents saved before it was refused still open. */
export function parseChartSource(input: unknown): ChartSource {
  const invalid = (message: string): ChartError => new ChartError("invalid_spec", `The chart source is not valid: ${message}`);
  if (!isPlainRecord(input)) throw invalid("it must be an object { tableId, columns? } or { url, refreshMinutes? }.");
  if (Object.hasOwn(input, "url")) return parseUrlSource(input, invalid);
  for (const key of Object.keys(input)) {
    if (key !== "tableId" && key !== "columns") throw invalid(`"${key.slice(0, 40)}" is not a field of a source.`);
  }
  const { tableId, columns } = input;
  if (typeof tableId !== "string" || tableId === "" || tableId.length > MAX_SOURCE_ID_LENGTH) throw invalid(`tableId must be a block id of 1 to ${MAX_SOURCE_ID_LENGTH} characters.`);
  if (columns === undefined) return { tableId };
  if (!Array.isArray(columns) || columns.length === 0 || columns.length > MAX_SOURCE_COLUMNS) throw invalid(`columns must list 1 to ${MAX_SOURCE_COLUMNS} column names.`);
  for (const name of columns) {
    if (typeof name !== "string" || name === "" || name.length > MAX_COLUMN_NAME_LENGTH) throw invalid(`a column name must be 1 to ${MAX_COLUMN_NAME_LENGTH} characters.`);
  }
  return { tableId, columns: columns.slice() as string[] };
}

function parseUrlSource(input: Record<string, unknown>, invalid: (message: string) => ChartError): ChartUrlSource {
  for (const key of Object.keys(input)) {
    if (key !== "url" && key !== "refreshMinutes") throw invalid(`"${key.slice(0, 40)}" is not a field of a URL source.`);
  }
  parseDataUrl(input.url, invalid);
  const url = input.url as string;
  const minutes = input.refreshMinutes;
  if (minutes === undefined) return { url };
  if (!Number.isInteger(minutes) || (minutes as number) < MIN_REFRESH_MINUTES || (minutes as number) > MAX_REFRESH_MINUTES) {
    throw invalid(`refreshMinutes must be a whole number from ${MIN_REFRESH_MINUTES} to ${MAX_REFRESH_MINUTES}.`);
  }
  return { url, refreshMinutes: minutes as number };
}

/** The source a command or tool was given, checked as parseChartSource does, and a column may be listed only once. */
export function parseChartSourceInput(input: unknown): ChartSource {
  const source = parseChartSource(input);
  if (!isChartUrlSource(source) && source.columns && new Set(source.columns).size !== source.columns.length) {
    throw new ChartError("invalid_spec", "The chart source is not valid: a column name may be listed only once.");
  }
  return source;
}

/** Whether an attr value is a source parseChartSource accepts. */
export function isChartSource(value: JsonValue): boolean {
  try {
    parseChartSource(value);
    return true;
  } catch (error) {
    if (error instanceof ChartError) return false;
    throw error;
  }
}

/** The source as a plain JSON value, for a block's attrs. */
export function chartSourceAttr(source: ChartSource): JsonValue {
  if (isChartUrlSource(source)) return source.refreshMinutes === undefined ? { url: source.url } : { url: source.url, refreshMinutes: source.refreshMinutes };
  return source.columns ? { tableId: source.tableId, columns: source.columns.slice() } : { tableId: source.tableId };
}

/** The columns of a table by name, the first of each name, made once per table: thousands of charts may choose from one. */
const columnsByName = new WeakMap<Table, ReadonlyMap<string, Column>>();

function columnsOf(table: Table): ReadonlyMap<string, Column> {
  let byName = columnsByName.get(table);
  if (!byName) {
    const named = new Map<string, Column>();
    for (const column of table.columns) if (!named.has(column.name)) named.set(column.name, column);
    columnsByName.set(table, (byName = named));
  }
  return byName;
}

/** The chosen columns of a table read from a table block (all of them when `columns` is left out), or why it cannot be drawn from. */
export function selectChartSourceColumns(whole: Table, columns?: readonly string[]): ChartSourceState {
  if (!columns) return { status: "ok", table: whole };
  const byName = columnsOf(whole);
  const chosen: Column[] = [];
  for (const name of columns) {
    const column = byName.get(name);
    if (!column) return { status: "invalid", message: `The table has no column "${name.slice(0, 60)}".` };
    chosen.push(column);
  }
  return { status: "ok", table: { ...whole, columns: chosen } };
}

/** The table a source draws from, read from the table block itself: its first row names the columns. */
export function readChartSourceTable(table: Block, columns?: readonly string[]): ChartSourceState {
  try {
    const cells = readTableBlockCells(table);
    if (!cells.ok) return { status: "invalid", message: cells.error.message };
    if (!cells.value.isWellFormed) return { status: "invalid", message: "The table has overlapping or missing cells." };
    return selectChartSourceColumns(tableFromCells(cells.value.rows, { header: true }), columns);
  } catch (error) {
    if (error instanceof ChartError) return { status: "invalid", message: error.message };
    throw error;
  }
}

/** Reads the table a chart follows in a document. */
export function readChartSource(doc: Doc, source: ChartTableSource): ChartSourceState {
  const table = findTableBlock(doc, source.tableId);
  if (!table) return { status: "missing", message: "The source table is gone." };
  return readChartSourceTable(table, source.columns);
}
