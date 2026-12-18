// What a writer needs to show a linked chart's data as it is now: the stored CSV of every chart that follows a table is
// replaced by that table's current data, when the table can be read. Nothing here touches the DOM.

import type { Block, Doc } from "@molat/engine";
import { MAX_INLINE_CSV_LENGTH } from "./chart-block.ts";
import { writeCsv } from "./csv.ts";
import { type ChartSourceState, isChartSource, parseChartSource, readChartSource } from "./source.ts";

/** The data a chart block should show in `doc`: the table's current data for a linked chart whose table can be read, else the block as it is. */
export function linkedChartData(doc: Doc, block: Block, reads: Map<string, ChartSourceState> = new Map()): Block {
  if (block.type !== "chart") return block;
  const attr = block.attrs?.source;
  if (attr === undefined || attr === null || !isChartSource(attr)) return block;
  const source = parseChartSource(attr);
  // Charts that follow the same columns of a table share one reading of it.
  const key = JSON.stringify([source.tableId, source.columns ?? null]);
  let state = reads.get(key);
  if (!state) {
    state = readChartSource(doc, source);
    reads.set(key, state);
  }
  if (state.status !== "ok") return block;
  const csv = writeCsv(state.table, { newline: "\n" });
  if (csv.length > MAX_INLINE_CSV_LENGTH || csv === block.attrs?.csv) return block;
  return { ...block, attrs: { ...block.attrs, csv } };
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

/**
 * The document with every linked chart holding its table's current data, for writers (Markdown, HTML, DOCX, PDF) to
 * draw from. A chart whose table is gone or cannot be read keeps the data it stores. The document itself is returned
 * when nothing changes. Walks with an explicit stack, so a deeply nested document cannot overflow it.
 */
export function resolveChartSources(doc: Doc): Doc {
  const reads = new Map<string, ChartSourceState>();
  const root = frameOf(doc.blocks);
  const stack: Frame[] = [root];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.child) {
      // The children of source[index] are done: put the block together again.
      const done = frame.child;
      frame.child = null;
      const block = frame.source[frame.index]!;
      const next = linkedChartData(doc, done.isChanged ? { ...block, children: done.out } : block, reads);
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
    const next = linkedChartData(doc, block, reads);
    frame.out.push(next);
    if (next !== block) frame.isChanged = true;
    frame.index++;
  }
  return root.isChanged ? { ...doc, blocks: root.out } : doc;
}
