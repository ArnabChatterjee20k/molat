// The stored CSV of charts that follow a table, brought up to date: for a writer, with each table's current data; for an
// edit that removes a table, with the table's last data. Nothing here touches the DOM.

import type { Attrs, Block, Doc, Operation } from "@molat/engine";
import { MAX_INLINE_CSV_LENGTH } from "./chart-block.ts";
import { writeCsv } from "./csv.ts";
import { type ChartSourceState, type ChartTableSource, isChartSource, isChartUrlSource, parseChartSource, readChartSourceTable, selectChartSourceColumns } from "./source.ts";
import { findTableBlock } from "./table-block.ts";

/** Most characters of CSV one call writes in all, the size of the most text a writer takes (the PDF writer's `maxTextLength`). */
export const MAX_RESOLVED_CSV_LENGTH = 2_000_000;

export interface ResolveChartSourcesOptions {
  /** Most characters of CSV written for all charts together. Charts past it keep their stored data. Defaults to MAX_RESOLVED_CSV_LENGTH. */
  readonly maxCharacters?: number;
  /** The document the source tables are looked up in, when `doc` is only a part of it (one slide). Defaults to `doc`. */
  readonly tablesFrom?: Doc;
}

interface Frame {
  readonly source: readonly Block[];
  readonly out: Block[];
  index: number;
  isChanged: boolean;
  /** The frame of the children of `source[index]` while they are being rewritten. */
  child: Frame | null;
}

const frameOf = (source: readonly Block[]): Frame => ({ source, out: [], index: 0, isChanged: false, child: null });

/** The table blocks of a document by id, and whether any chart in it follows a table, from one walk with an explicit stack. */
function tablesOf(doc: Doc): { tables: Map<string, Block>; hasLinkedChart: boolean } {
  const tables = new Map<string, Block>();
  let hasLinkedChart = false;
  const stack: Block[] = [...doc.blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.type === "table" && !tables.has(block.id)) tables.set(block.id, block);
    if (block.type === "chart" && block.attrs?.source != null) hasLinkedChart = true;
    if (block.children) for (let i = block.children.length - 1; i >= 0; i--) stack.push(block.children[i]!);
  }
  return { tables, hasLinkedChart };
}

/**
 * A reader of the CSV a linked chart's source gives now, for callers that write many charts (writers, the editor's
 * follower). Bounded work: each table is read once, the CSV of each distinct (table, columns) pair is written once,
 * and every character written is charged against `maxCharacters`. `read` gives null for a source whose table is not
 * there or cannot be drawn from, and once the budget is used up for every source after that.
 */
export function createLinkedCsvReader(tableOf: (tableId: string) => Block | undefined, maxCharacters: number = MAX_RESOLVED_CSV_LENGTH): (source: ChartTableSource) => string | null {
  let remaining = maxCharacters;
  let isUsedUp = false;
  const reads = new Map<string, ChartSourceState>();
  const written = new Map<string, string | null>();
  return (source) => {
    if (isUsedUp) return null;
    const table = tableOf(source.tableId);
    if (!table) return null;
    const key = JSON.stringify([source.tableId, source.columns ?? null]);
    let csv = written.get(key);
    if (csv === undefined) {
      let whole = reads.get(source.tableId);
      if (!whole) {
        whole = readChartSourceTable(table);
        reads.set(source.tableId, whole);
      }
      const state = whole.status === "ok" ? selectChartSourceColumns(whole.table, source.columns) : whole;
      csv = state.status === "ok" ? writeCsv(state.table, { newline: "\n" }) : null;
      if (csv !== null && csv.length > MAX_INLINE_CSV_LENGTH) {
        // Written for nothing: still charged, so repeating it cannot cost more than the budget.
        remaining -= csv.length;
        if (remaining < 0) isUsedUp = true;
        csv = null;
      }
      written.set(key, csv);
    }
    if (csv === null || isUsedUp) return null;
    if (csv.length > remaining) {
      isUsedUp = true;
      return null;
    }
    remaining -= csv.length;
    return csv;
  };
}

/**
 * The document with every linked chart holding its table's current data, for writers (Markdown, HTML, DOCX, PDF) to
 * draw from. A chart whose table is gone or cannot be read keeps the data it stores. The document itself is returned
 * when nothing changes. Work is bounded as `createLinkedCsvReader` says, with `maxCharacters` for all charts together;
 * charts past it keep their stored data. Walks with explicit stacks, so a deeply nested document cannot overflow the call stack.
 */
export function resolveChartSources(doc: Doc, options: ResolveChartSourcesOptions = {}): Doc {
  const own = tablesOf(doc);
  if (!own.hasLinkedChart) return doc;
  const tables = options.tablesFrom ? tablesOf(options.tablesFrom).tables : own.tables;
  const read = createLinkedCsvReader((id) => tables.get(id), options.maxCharacters);

  const resolve = (block: Block): Block => {
    if (block.type !== "chart") return block;
    const attr = block.attrs?.source;
    if (attr === undefined || attr === null || !isChartSource(attr)) return block;
    const source = parseChartSource(attr);
    // A URL chart's data is what the block stores.
    if (isChartUrlSource(source)) return block;
    const csv = read(source);
    if (csv === null || csv === block.attrs?.csv) return block;
    return { ...block, attrs: { ...block.attrs, csv } };
  };

  const root = frameOf(doc.blocks);
  const stack: Frame[] = [root];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.child) {
      // The children of source[index] are done: put the block together again.
      const done = frame.child;
      frame.child = null;
      const block = frame.source[frame.index]!;
      const next = resolve(done.isChanged ? { ...block, children: done.out } : block);
      frame.out.push(next);
      if (next !== block) frame.isChanged = true;
      frame.index++;
      continue;
    }
    if (frame.index >= frame.source.length) {
      stack.pop();
      continue;
    }
    const block = frame.source[frame.index]!;
    if (block.children && block.children.length > 0) {
      frame.child = frameOf(block.children);
      stack.push(frame.child);
      continue;
    }
    const next = resolve(block);
    frame.out.push(next);
    if (next !== block) frame.isChanged = true;
    frame.index++;
  }
  return root.isChanged ? { ...doc, blocks: root.out } : doc;
}

/** The charts of a document that follow a table and the tables they name, in document order, from one walk with an explicit stack. */
function linkedCharts(doc: Doc): { block: Block; source: ChartTableSource }[] {
  const found: { block: Block; source: ChartTableSource }[] = [];
  const stack: Block[] = [...doc.blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    const attr = block.type === "chart" ? block.attrs?.source : undefined;
    const source = attr !== undefined && isChartSource(attr) ? parseChartSource(attr) : undefined;
    if (source && !isChartUrlSource(source)) found.push({ block, source });
    if (block.children) for (let i = block.children.length - 1; i >= 0; i--) stack.push(block.children[i]!);
  }
  return found;
}

/** What an edit that removed tables leaves to do for the charts that followed them. */
export interface KeptChartData {
  /** One `set_block` for each chart to update, with its table's last data. */
  readonly ops: readonly (Extract<Operation, { type: "set_block" }> & { readonly attrs: Attrs })[];
  /** Charts of a removed table left with the data they already store: past `maxCharts` or the character budget, or of a table that cannot be drawn from. */
  readonly notRefreshed: number;
}

/**
 * The last data of the tables `before` held and `now` no longer has, for the charts of `now` that followed them. For
 * whoever applied the edit that removed the tables. Linear in the documents: each table is read once and the CSV written
 * is bounded as `createLinkedCsvReader` says. `maxCharts` caps the charts updated, the first ones in document order (default: no cap).
 */
export function keptChartData(before: Doc, now: Doc, options: { readonly maxCharts?: number } = {}): KeptChartData {
  const maxCharts = options.maxCharts ?? Number.POSITIVE_INFINITY;
  const ops: KeptChartData["ops"][number][] = [];
  let notRefreshed = 0;
  const read = createLinkedCsvReader((id) => findTableBlock(before, id));
  for (const { block, source } of linkedCharts(now)) {
    if (findTableBlock(now, source.tableId) || !findTableBlock(before, source.tableId)) continue;
    const csv = read(source);
    if (csv !== null && csv === block.attrs?.csv) continue;
    if (csv === null || ops.length >= maxCharts) notRefreshed++;
    else ops.push({ type: "set_block", blockId: block.id, attrs: { ...block.attrs, csv } });
  }
  return { ops, notRefreshed };
}
