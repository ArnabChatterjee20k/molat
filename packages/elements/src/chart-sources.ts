// Keeps the charts of an editor drawn from the tables they follow: when a document change touches a
// chart's source table, the chart gets the table as it is now.

import { type ChartSource, type ChartSourceState, findTableBlock, isChartSource, MAX_INLINE_CSV_LENGTH, MAX_RESOLVED_CSV_LENGTH, parseChartSource, readChartSource, writeCsv } from "@molat/charts";
import { findBlock } from "@molat/engine";
import type { Block, Doc, EditorChange, EditorController, JsonValue, Operation } from "@molat/engine";
import type { MolatChart } from "./chart.ts";

/** What a chart's source was last read from: the same source attr and the same table block mean the same state. */
interface Reading {
  readonly sourceAttr: JsonValue;
  readonly table: Block | undefined;
  readonly state: ChartSourceState;
}

/**
 * Keeps the charts of a text box in step with their source tables: call `update` after a change of the document (with
 * the change when there is one), `stop` when the text box goes. When a change made through this editor (not one that
 * arrives through sync) removes a table, the charts that followed it keep the table's last data, so reloading shows
 * what was last drawn. The charts are found in the document, drawn or not. The data is written outside the undo
 * history, so undo and redo keep their steps; a table that comes back is followed again and shows its own data.
 */
export interface ChartSourceFollower {
  update(change?: EditorChange): void;
  stop(): void;
}

/** The kind of actor the sync binding applies remote changes as. */
const SYNC_ACTOR_KIND = "system";

/** The linked charts of a document and the tables they name, from one walk with an explicit stack. */
function linkedCharts(doc: Doc): { block: Block; source: ChartSource }[] {
  const found: { block: Block; source: ChartSource }[] = [];
  const stack: Block[] = [...doc.blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    const attr = block.type === "chart" ? block.attrs?.source : undefined;
    if (attr !== undefined && isChartSource(attr)) found.push({ block, source: parseChartSource(attr) });
    if (block.children) for (const child of block.children) stack.push(child);
  }
  return found;
}

/** Operations that give the charts of `now` that followed a table `before` held and `now` no longer has that table's last data. */
function keptDataOps(before: Doc, now: Doc): Operation[] {
  const ops: Operation[] = [];
  const written = new Map<string, string | null>();
  let remaining = MAX_RESOLVED_CSV_LENGTH;
  for (const { block, source } of linkedCharts(now)) {
    if (remaining <= 0) break;
    if (findTableBlock(now, source.tableId)) continue;
    const key = JSON.stringify([source.tableId, source.columns ?? null]);
    let csv = written.get(key);
    if (csv === undefined) {
      const state = readChartSource(before, source);
      csv = state.status === "ok" ? writeCsv(state.table, { newline: "\n" }) : null;
      written.set(key, csv);
    }
    if (csv === null || csv.length > MAX_INLINE_CSV_LENGTH || csv === block.attrs?.csv) continue;
    remaining -= csv.length;
    ops.push({ type: "set_block", blockId: block.id, attrs: { ...block.attrs, csv } });
  }
  return ops;
}

/**
 * Gives every `<molat-chart>` in `surface` whose block has a `source` the state of that source, now
 * and on each `update`. A table that did not change since the last update is not read again.
 */
export function followChartSources(surface: HTMLElement, controller: EditorController): ChartSourceFollower {
  const readings = new WeakMap<Element, Reading>();
  let lastDoc = controller.doc;

  function refresh(change?: EditorChange): void {
    const doc = controller.doc;
    const before = lastDoc;
    lastDoc = doc;
    for (const element of surface.querySelectorAll<MolatChart>("molat-chart[data-block-id]")) {
      const id = element.getAttribute("data-block-id")!;
      const block = findBlock(doc, id);
      const sourceAttr = block?.attrs?.source;
      if (sourceAttr === undefined || !isChartSource(sourceAttr)) {
        readings.delete(element);
        element.sourceState = null;
        continue;
      }
      const source: ChartSource = parseChartSource(sourceAttr);
      const table = findTableBlock(doc, source.tableId);
      const last = readings.get(element);
      if (last && last.sourceAttr === sourceAttr && last.table === table) continue;
      const state = readChartSource(doc, source);
      readings.set(element, { sourceAttr, table, state });
      element.sourceState = state;
    }
    // Only a change made through this editor writes the data down; one from sync is written by the editor that made it.
    if (change?.docChanged && change.actor.kind !== SYNC_ACTOR_KIND && change.transaction.ops.some((op) => op.type === "remove_block")) {
      const ops = keptDataOps(before, doc);
      if (ops.length > 0) controller.apply({ ops, actor: change.actor, addToHistory: false });
    }
  }

  // A chart block the view draws later (a remote change, a first render) gets its state when its element joins.
  const observer = typeof MutationObserver === "function" ? new MutationObserver(() => refresh()) : null;
  observer?.observe(surface, { childList: true, subtree: true });
  refresh();
  return {
    update: (change) => refresh(change),
    stop: () => observer?.disconnect(),
  };
}
