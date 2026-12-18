// What a writer needs to show a linked chart's data as it is now: the stored CSV of every chart that follows a table is
// replaced by that table's current data, when the table can be read. Nothing here touches the DOM.

import type { Block, Doc } from "@molat/engine";
import { MAX_INLINE_CSV_LENGTH } from "./chart-block.ts";
import { writeCsv } from "./csv.ts";
import { type ChartSourceState, isChartSource, parseChartSource, readChartSourceTable, selectChartSourceColumns } from "./source.ts";

/** Most characters of CSV one call writes in all, the size of the most text a writer takes (the PDF writer's `maxTextLength`). */
export const MAX_RESOLVED_CSV_LENGTH = 2_000_000;

export interface ResolveChartSourcesOptions {
  /** Most characters of CSV written for all charts together. Charts past it keep their stored data. Defaults to MAX_RESOLVED_CSV_LENGTH. */
  readonly maxCharacters?: number;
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

/** The table blocks of a document by id, and whether any chart follows a table, from one walk with an explicit stack. */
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
 * The document with every linked chart holding its table's current data, for writers (Markdown, HTML, DOCX, PDF) to
 * draw from. A chart whose table is gone or cannot be read keeps the data it stores. The document itself is returned
 * when nothing changes.
 *
 * Bounded work: each table is read once, the CSV of each distinct (table, columns) pair is written once, and every
 * character written counts against `maxCharacters`; once it is used up the remaining charts keep their stored data.
 * Walks with explicit stacks, so a deeply nested document cannot overflow the call stack.
 */
export function resolveChartSources(doc: Doc, options: ResolveChartSourcesOptions = {}): Doc {
  const { tables, hasLinkedChart } = tablesOf(doc);
  if (!hasLinkedChart) return doc;
  let remaining = options.maxCharacters ?? MAX_RESOLVED_CSV_LENGTH;
  let isUsedUp = false;
  const reads = new Map<string, ChartSourceState>();
  const written = new Map<string, string | null>();

  const resolve = (block: Block): Block => {
    if (isUsedUp || block.type !== "chart") return block;
    const attr = block.attrs?.source;
    if (attr === undefined || attr === null || !isChartSource(attr)) return block;
    const source = parseChartSource(attr);
    const table = tables.get(source.tableId);
    if (!table) return block;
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
    if (csv === null || isUsedUp) return block;
    if (csv.length > remaining) {
      isUsedUp = true;
      return block;
    }
    remaining -= csv.length;
    return csv === block.attrs?.csv ? block : { ...block, attrs: { ...block.attrs, csv } };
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
