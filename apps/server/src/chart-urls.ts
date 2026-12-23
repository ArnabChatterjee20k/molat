// Charts that follow a URL: the server fetches the CSV for the chart tools, and again on a schedule for the documents
// that are open. What it read is stored in the chart block, so editors and exporters never fetch. The addresses, and
// what they answer, can come from anyone: `fetchPublic` checks where a request goes, and the size, number and rate are capped here.
import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ChartError, chartBlock, type ChartUrlSource, CSV_CONTENT_TYPES, DEFAULT_REFRESH_MINUTES, isChartSource, isChartUrlSource, MAX_INLINE_CSV_LENGTH, parseChartSource, renderChart } from "@molat/charts";
import { fetchPublic, UnfurlError, type FetchPolicy } from "@molat/embeds/server";
import type { Attrs, BlockId, Result } from "@molat/engine";
import { storedBlocksOfType, writeStoredAttrs, type StoredAttrs } from "@molat/sync";
import type { Rate } from "./limits.ts";
import { logEvent } from "./log.ts";
import { storedCsv } from "./mcp-charts.ts";
import type { Room } from "./room.ts";
import { KeyedBuckets } from "./unfurl.ts";

export interface ChartUrlOptions {
  /** Address checks and timeouts for `fetchPublic`. */
  policy?: Omit<FetchPolicy, "maxBytes">;
  /** Fetches for one document's schedule, and separately for one actor's tool calls. Default 20 at once, then 4 a minute. */
  rate?: Rate;
  /** How often open documents are looked through for charts that are due. Default 30 s. */
  checkIntervalMs?: number;
  /** Milliseconds, for the schedule and the rates. */
  now?: () => number;
}

/** What the schedule needs from the server around it. */
export interface ChartUrlRooms {
  /** The loaded documents someone is connected to. */
  openRooms(): Iterable<Room>;
  isOpen(room: Room): boolean;
}

export interface ChartUrls {
  /** The CSV at a source's address, for a tool call, or the fetch's own error code and message. */
  read(actor: string, documentId: string, source: ChartUrlSource): Promise<Result<string>>;
  /** Stops the schedule and every fetch under way. */
  close(): void;
}

/** Charts of one document that are refreshed; the rest keep their data. */
export const maxUrlChartsPerDocument = 20;
/** Documents refreshed at once, one fetch each. */
const maxConcurrentDocuments = 4;
/** Tool calls that may be fetching at once. */
const maxConcurrentReads = 16;
/** After this long on one document, its other charts wait for the next check, so slow hosts don't hold up other documents. */
const maxDocumentMs = 10_000;
/** The most bytes the CSV a chart keeps can take in UTF-8, with a byte order mark. */
const maxCsvBytes = 3 * MAX_INLINE_CSV_LENGTH + 3;
/** Remembered fetches. More than the schedule can make within the shortest interval, so one forgotten here is old. */
const maxRememberedFetches = 100_000;
const defaultRate: Rate = { perSecond: 4 / 60, burst: 20 };
/** Who writes refreshed data: no person, so it is in nobody's undo history. */
const refreshOrigin = { actor: { kind: "system", id: "chart-url" } } as const;

interface UrlChart extends StoredAttrs {
  readonly source: ChartUrlSource;
}

/** The charts of a room's document that follow a URL, up to `maxUrlChartsPerDocument`. */
function urlChartsOf(room: Room): UrlChart[] {
  const charts: UrlChart[] = [];
  for (const { id, attrs } of storedBlocksOfType(room.doc, chartBlock.type)) {
    if (attrs.source === undefined || (attrs.file !== undefined && attrs.file !== null) || !isChartSource(attrs.source)) continue;
    const source = parseChartSource(attrs.source);
    if (isChartUrlSource(source)) charts.push({ id, attrs, source });
    if (charts.length === maxUrlChartsPerDocument) break;
  }
  return charts;
}

export function createChartUrls(options: ChartUrlOptions & ChartUrlRooms): ChartUrls {
  const now = options.now ?? (() => performance.now());
  const budget = new KeyedBuckets(options.rate ?? defaultRate, 100_000, now);
  const policy: FetchPolicy = { userAgent: "MolatCharts/1.0", ...options.policy, maxBytes: maxCsvBytes };
  const closing = new AbortController();
  /** When each document's address was last fetched, oldest first. Kept after the room closes, so opening a document again doesn't fetch early. */
  const fetchedAt = new Map<string, number>();
  /** Documents waiting to be refreshed, or being refreshed. */
  const waiting = new Set<Room>();
  const refreshing = new Set<Room>();
  let reads = 0;

  const fetchKey = (documentId: string, url: string): string => createHash("sha256").update(`${documentId} ${url}`).digest("base64");

  async function fetchCsv(documentId: string, url: string): Promise<string> {
    const key = fetchKey(documentId, url);
    fetchedAt.delete(key);
    fetchedAt.set(key, now());
    if (fetchedAt.size > maxRememberedFetches) fetchedAt.delete(fetchedAt.keys().next().value!);
    const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(policy.timeoutMs ?? 5000)]);
    // As for a data file: whatever the type says, the body is only read as capped CSV text, and a host may name none.
    return (await fetchPublic(new URL(url), { accept: [...CSV_CONTENT_TYPES, ""], signal }, policy)).body;
  }

  async function read(actor: string, documentId: string, { url }: ChartUrlSource): Promise<Result<string>> {
    if (!budget.take(`actor ${actor}`)) return { ok: false, error: { code: "rate_limited", message: "Too many charts from URLs; retry later.", fix: "Wait a minute, or pass the data as csv." } };
    if (reads >= maxConcurrentReads) return { ok: false, error: { code: "busy", message: "The server is fetching too many charts now.", fix: "Retry in a few seconds." } };
    reads += 1;
    try {
      return { ok: true, value: await fetchCsv(documentId, url) };
    } catch (error) {
      if (!(error instanceof UnfurlError)) throw error;
      return { ok: false, error: { code: error.code, message: error.message, fix: "Pass a public http or https address that answers with CSV, or pass the data as csv." } };
    } finally {
      reads -= 1;
    }
  }

  /** The charts due for a fetch, by address: charts of one document that share an address share its fetch. */
  function dueCharts(room: Room): Map<string, UrlChart[]> {
    const byUrl = new Map<string, UrlChart[]>();
    for (const chart of urlChartsOf(room)) {
      const same = byUrl.get(chart.source.url);
      if (same) same.push(chart);
      else byUrl.set(chart.source.url, [chart]);
    }
    for (const [url, charts] of byUrl) {
      const last = fetchedAt.get(fetchKey(room.documentId, url));
      const minutes = Math.min(...charts.map(({ source }) => source.refreshMinutes ?? DEFAULT_REFRESH_MINUTES));
      if (last !== undefined && now() - last < minutes * 60_000) byUrl.delete(url);
    }
    return byUrl;
  }

  async function refresh(room: Room): Promise<void> {
    const { documentId } = room;
    const isCurrent = () => !closing.signal.aborted && options.isOpen(room);
    if (!isCurrent()) return;
    const startedAt = now();
    /** The new data of each chart that draws with it, and the attrs it was checked against. */
    const drawn = new Map<BlockId, { url: string; spec: string; csv: string }>();
    for (const [url, charts] of dueCharts(room)) {
      if (now() - startedAt > maxDocumentMs || !isCurrent() || !budget.take(`document ${documentId}`)) break;
      const failed = (error: unknown): void => {
        if (!(error instanceof UnfurlError || error instanceof ChartError)) throw error;
        // The host only: a path or query can hold a key.
        if (!closing.signal.aborted) logEvent("warn", "chart_url.not_refreshed", { documentId, host: new URL(url).host, code: error.code });
      };
      try {
        const { csv, table } = storedCsv(await fetchCsv(documentId, url), true);
        for (const { id, attrs } of charts) {
          if (attrs.csv === csv) continue;
          try {
            // Data the chart can't draw is not taken: it keeps what it shows now.
            renderChart(table, attrs.spec);
            drawn.set(id, { url, spec: JSON.stringify(attrs.spec), csv });
          } catch (error) {
            failed(error);
          }
          await nextTurn();
        }
      } catch (error) {
        failed(error);
      }
    }
    if (drawn.size === 0 || !isCurrent()) return;
    // The document may have changed since: only a chart that still follows the address, with the settings that were checked, takes the data.
    const changes: { id: BlockId; attrs: Attrs }[] = [];
    let growth = 0;
    for (const { id, attrs, source } of urlChartsOf(room)) {
      const next = drawn.get(id);
      if (!next || next.url !== source.url || next.spec !== JSON.stringify(attrs.spec) || next.csv === attrs.csv) continue;
      growth += Buffer.byteLength(next.csv) - (typeof attrs.csv === "string" ? Buffer.byteLength(attrs.csv) : 0);
      changes.push({ id, attrs: { ...attrs, csv: next.csv } });
    }
    if (changes.length === 0) return;
    const { isApplied } = await room.edit(refreshOrigin, Math.max(0, growth), (ydoc) => writeStoredAttrs(ydoc, changes, refreshOrigin));
    logEvent(isApplied ? "info" : "warn", isApplied ? "chart_url.refreshed" : "chart_url.no_room", { documentId, charts: changes.length });
  }

  /** Refreshes waiting documents, oldest first, until none waits. */
  async function work(): Promise<void> {
    for (const room of waiting) {
      waiting.delete(room);
      refreshing.add(room);
      try {
        await refresh(room);
      } catch (error) {
        logEvent("error", "chart_url.refresh_failed", { documentId: room.documentId, error });
      } finally {
        refreshing.delete(room);
      }
      // Looking through a document takes time in its size: other work runs in between.
      await nextTurn();
    }
  }

  let workers = 0;
  function check(): void {
    for (const room of options.openRooms()) if (!refreshing.has(room)) waiting.add(room);
    while (workers < maxConcurrentDocuments && workers < waiting.size) {
      workers += 1;
      void work().finally(() => (workers -= 1));
    }
  }

  // One timer for every document.
  const timer = setInterval(check, options.checkIntervalMs ?? 30_000);
  timer.unref();

  return {
    read,
    close() {
      clearInterval(timer);
      waiting.clear();
      closing.abort();
    },
  };
}
