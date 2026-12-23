// The data of charts whose CSV is an uploaded file, loaded before a document is written to another format: a writer runs
// at once and can't fetch. The addresses and the files can come from anyone, so the number of files, their total size
// and the time are capped here, and each file by whoever loads it (`fetchChartData` keeps DATA_FILE_LIMITS).
import type { Block, BlockId } from "@molat/engine";
import { MAX_INLINE_CSV_LENGTH } from "./chart-block.ts";
import { readCsv } from "./csv.ts";
import { type ChartDataFile, isChartDataFile, parseChartDataFile } from "./data-file.ts";
import { ChartError } from "./error.ts";
import type { Table } from "./table.ts";

/** Different files one export loads. */
export const MAX_CHART_FILES = 20;
/** The size of the data one export draws from files, counted for each chart: every cell's characters plus one. One file of the largest size, or several smaller ones. */
export const MAX_CHART_FILES_LENGTH = 6_000_000;
/** How long one export waits for all its files. */
export const CHART_FILES_TIMEOUT_MS = 15_000;
/** Files loaded at once. Each may take the memory of a large table. */
const loadsAtOnce = 2;

/**
 * Loads a chart's data file, or rejects. `fetchChartData` is one, for a page or a server that may fetch any address;
 * a server that takes documents from others gives it a `fetch` that only reaches public addresses. `signal` aborts when
 * the time for all files is up.
 */
export type LoadChartFile = (file: ChartDataFile, options: { readonly signal: AbortSignal }) => Promise<Table>;

/** The tables of charts whose data is a file, by block id. A chart that isn't here is written as its title. */
export type LoadedChartFiles = ReadonlyMap<BlockId, Table>;

const none: LoadedChartFiles = new Map();

const lengthOf = (table: Table): number => {
  let length = 0;
  for (const { cells } of table.columns) for (const cell of cells) length += cell.length + 1;
  return length;
};

/**
 * The data of every chart in `blocks` that keeps it in a file, for a writer to draw from (see `chartTableOf`). Charts
 * come in document order; one whose file fails to load, or past a cap, is left out. Never rejects for a file.
 */
export async function loadChartFiles(blocks: readonly Block[], load: LoadChartFile | undefined, timeoutMs: number = CHART_FILES_TIMEOUT_MS): Promise<LoadedChartFiles> {
  if (!load) return none;
  // Both in document order.
  const charts: { id: BlockId; url: string }[] = [];
  const files = new Map<string, ChartDataFile>();
  const stack: Block[] = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    const attr = block.type === "chart" ? block.attrs?.file : undefined;
    if (attr !== undefined && attr !== null && isChartDataFile(attr)) {
      const file = parseChartDataFile(attr);
      if (files.has(file.url) || files.size < MAX_CHART_FILES) {
        if (!files.has(file.url)) files.set(file.url, file);
        charts.push({ id: block.id, url: file.url });
      }
    }
    if (block.children) for (let i = block.children.length - 1; i >= 0; i--) stack.push(block.children[i]!);
  }
  if (charts.length === 0) return none;

  const tables = new Map<string, { readonly table: Table; readonly length: number }>();
  const timeUp = new AbortController();
  let endWait = () => {};
  // Ends the wait also for a `load` that doesn't heed the signal.
  const ended = new Promise<void>((resolve) => (endWait = resolve));
  const timer = setTimeout(() => {
    timeUp.abort(new Error("The time for loading chart files is up."));
    endWait();
  }, timeoutMs);
  let loaded = 0;
  const waiting = files.values();
  const work = async (): Promise<void> => {
    for (const file of waiting) {
      if (timeUp.signal.aborted || loaded > MAX_CHART_FILES_LENGTH) return;
      try {
        const table = await load(file, { signal: timeUp.signal });
        if (timeUp.signal.aborted) return;
        const length = lengthOf(table);
        loaded += length;
        tables.set(file.url, { table, length });
      } catch {
        // The chart is written as its title.
      }
    }
  };
  try {
    await Promise.race([Promise.all(Array.from({ length: loadsAtOnce }, work)), ended]);
  } finally {
    clearTimeout(timer);
  }

  const byChart = new Map<BlockId, Table>();
  let remaining = MAX_CHART_FILES_LENGTH;
  for (const { id, url } of charts) {
    const file = tables.get(url);
    if (!file || file.length > remaining) continue;
    // Counted for each chart, also of the same file: drawing costs as much each time.
    remaining -= file.length;
    byChart.set(id, file.table);
  }
  return byChart;
}

/** The data a writer draws a chart from: its file's when that was loaded, else the CSV in the block. Throws a ChartError when there is none it can read. */
export function chartTableOf(block: Block, files: LoadedChartFiles = none): Table {
  const { csv, file } = block.attrs ?? {};
  if (file !== undefined && file !== null) {
    const table = files.get(block.id);
    if (table) return table;
    throw new ChartError("data_unavailable", "The chart's data file was not loaded.");
  }
  if (typeof csv !== "string") throw new ChartError("data_unavailable", "The chart has no data.");
  return readCsv(csv, { header: true, limits: { maxLength: MAX_INLINE_CSV_LENGTH } });
}
