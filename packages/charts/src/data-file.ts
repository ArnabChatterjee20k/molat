// A chart's data kept in an uploaded CSV file instead of inline: the block stores where the file is, and whoever draws
// the chart fetches and reads it here. The file is untrusted: its address, size, rows and columns are checked, and what
// it holds is read as CSV text only. Nothing here touches the DOM; `fetch` is the platform's (browsers, Node, workers).

import type { JsonValue } from "@molat/engine";
import { type CsvLimits, readCsv } from "./csv.ts";
import { ChartError } from "./error.ts";
import type { Table } from "./table.ts";

/** Where a chart's data file is: an http(s) address the file can be read from, and the name it was uploaded with. */
export interface ChartDataFile {
  readonly url: string;
  readonly name?: string;
}

/** Longest address a data file may have. */
export const MAX_DATA_FILE_URL_LENGTH = 2_048;
/** Longest name a data file may have. */
export const MAX_DATA_FILE_NAME_LENGTH = 200;

/** The most a data file may hold: its size in bytes, and what the reader accepts of it. Smaller than `LARGE_CSV_LIMITS`, since a page reads it. */
export const DATA_FILE_LIMITS: Readonly<{ maxBytes: number } & CsvLimits> = Object.freeze({
  maxBytes: 5_000_000,
  maxLength: 5_000_000,
  maxRows: 100_000,
  maxColumns: 200,
  maxCells: 1_000_000,
  maxCellLength: 32_767,
});

const isPlainRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** An address chart data is read from, checked: http or https, without a user name or password, and not too long. `invalid` makes the error for one that is not. */
export function parseDataUrl(url: unknown, invalid: (message: string) => ChartError): URL {
  if (typeof url !== "string" || url.length === 0 || url.length > MAX_DATA_FILE_URL_LENGTH) throw invalid(`url must be an address of 1 to ${MAX_DATA_FILE_URL_LENGTH} characters.`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw invalid("url must be a full address.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw invalid("url must be an http or https address.");
  if (parsed.username !== "" || parsed.password !== "") throw invalid("url must not carry a user name or password.");
  return parsed;
}

/** The data file an attr holds, checked; throws ChartError("invalid_spec") for anything else. */
export function parseChartDataFile(input: unknown): ChartDataFile {
  const invalid = (message: string): ChartError => new ChartError("invalid_spec", `The chart data file is not valid: ${message}`);
  if (!isPlainRecord(input)) throw invalid("it must be an object { url, name? }.");
  for (const key of Object.keys(input)) if (key !== "url" && key !== "name") throw invalid(`"${key.slice(0, 40)}" is not a field of a data file.`);
  const { url, name } = input;
  parseDataUrl(url, invalid);
  if (name === undefined) return { url: url as string };
  // eslint-disable-next-line no-control-regex
  if (typeof name !== "string" || name.length === 0 || name.length > MAX_DATA_FILE_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(name)) {
    throw invalid(`name must be 1 to ${MAX_DATA_FILE_NAME_LENGTH} characters without control characters.`);
  }
  return { url: url as string, name };
}

/** Whether an attr value is a data file parseChartDataFile accepts. */
export function isChartDataFile(value: JsonValue): boolean {
  try {
    parseChartDataFile(value);
    return true;
  } catch (error) {
    if (error instanceof ChartError) return false;
    throw error;
  }
}

/** The data file as a plain JSON value, for a block's attrs. */
export function chartDataFileAttr(file: ChartDataFile): JsonValue {
  return file.name === undefined ? { url: file.url } : { url: file.url, name: file.name };
}

/** What `fetchChartData` takes besides the file. */
export interface FetchChartDataOptions {
  /** Stops the read; the call then rejects with the signal's reason. */
  readonly signal?: AbortSignal;
  /** The fetch to use. Defaults to the platform's. */
  readonly fetch?: typeof fetch;
}

const unavailable = (message: string): ChartError => new ChartError("data_unavailable", message);

/**
 * Content types a data file is read from. Beyond CSV and plain text: tab-separated text, which the panel lets a person
 * attach; `application/vnd.ms-excel`, which Windows labels .csv files; and `application/octet-stream`, the default of
 * object stores. A host that names no type is accepted too. Whatever the type, the body is only ever read as capped CSV text.
 */
export const CSV_CONTENT_TYPES: readonly string[] = Object.freeze([
  "text/csv",
  "text/plain",
  "text/comma-separated-values",
  "text/tab-separated-values",
  "application/csv",
  "application/vnd.ms-excel",
  "application/octet-stream",
]);

/**
 * Fetches a chart's data file and reads it as CSV. Bounded: the address is checked, no credentials or cookies are
 * sent, the body is read in chunks and stops at `DATA_FILE_LIMITS.maxBytes`, and the text is read with the rows,
 * columns and cells limits. Rejects with a ChartError (`data_unavailable` for a failed or refused fetch, the reader's
 * own codes for a file that is too large or not CSV); other errors (an abort) pass through.
 */
export async function fetchChartData(file: ChartDataFile, options: FetchChartDataOptions = {}): Promise<Table> {
  const { url } = parseChartDataFile(file);
  const fetcher = options.fetch ?? (typeof fetch === "function" ? fetch : undefined);
  if (typeof fetcher !== "function") throw unavailable("This environment cannot fetch the data file.");
  let response: Response;
  try {
    response = await fetcher(url, { credentials: "omit", referrerPolicy: "no-referrer", redirect: "follow", ...(options.signal ? { signal: options.signal } : {}) });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw unavailable("The data file could not be loaded.");
  }
  const refuse = (error: ChartError): never => {
    // Tells the host to stop sending.
    void response.body?.cancel().catch(() => undefined);
    throw error;
  };
  if (!response.ok) refuse(unavailable(`The data file could not be loaded (status ${response.status}).`));
  const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "" && !CSV_CONTENT_TYPES.includes(type)) refuse(unavailable("The data file is not a CSV file."));
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > DATA_FILE_LIMITS.maxBytes) refuse(new ChartError("input_too_large", `The data file is larger than ${DATA_FILE_LIMITS.maxBytes} bytes.`));
  const text = await readText(response, options.signal);
  const { maxBytes: _maxBytes, ...limits } = DATA_FILE_LIMITS;
  return readCsv(text, { header: true, limits });
}

/** The body as text, read in chunks and refused once it passes the size limit, whatever the host declared. */
async function readText(response: Response, signal: AbortSignal | undefined): Promise<string> {
  const max = DATA_FILE_LIMITS.maxBytes;
  const body = response.body;
  if (!body) {
    const text = await response.text();
    if (text.length > max) throw new ChartError("input_too_large", `The data file is larger than ${max} bytes.`);
    return text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new Error("The read was stopped.");
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) throw new ChartError("input_too_large", `The data file is larger than ${max} bytes.`);
      chunks.push(value);
    }
  } finally {
    // Stops the download when it is refused or aborted.
    void reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}
