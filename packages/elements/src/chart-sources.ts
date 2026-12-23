// Keeps the charts of an editor drawn from the tables they follow: when a document change touches a
// chart's source table, the chart gets the table as it is now.

import { type ChartSourceState, findTableBlock, isChartSource, isChartUrlSource, keptChartData, parseChartSource, readChartSource } from "@molat/charts";
import { findBlock } from "@molat/engine";
import type { Actor, Block, EditorChange, EditorController, JsonValue } from "@molat/engine";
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

/** Changes from other replicas are written down by the editor that made them. A controller that doesn't set `isRemote` still names the sync actor. */
const isFromSync = ({ isRemote, actor }: EditorChange): boolean => isRemote === true || (actor.kind === "system" && actor.id === "sync");

/** The actor the follower writes kept data as: not a person, so a suggestion mode or another author's pending suggestion cannot turn it into a suggestion or refuse it. */
const CHART_SOURCE_ACTOR: Actor = { kind: "system", id: "chart-source" };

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
      const source = sourceAttr !== undefined && isChartSource(sourceAttr) ? parseChartSource(sourceAttr) : undefined;
      // A chart that follows a URL shows what the block stores, which the server keeps current.
      if (sourceAttr === undefined || source === undefined || isChartUrlSource(source)) {
        readings.delete(element);
        element.sourceState = null;
        continue;
      }
      const table = findTableBlock(doc, source.tableId);
      const last = readings.get(element);
      if (last && last.sourceAttr === sourceAttr && last.table === table) continue;
      const state = readChartSource(doc, source);
      readings.set(element, { sourceAttr, table, state });
      element.sourceState = state;
    }
    // Any change applied by this editor writes the data down (a person, an agent, a stream or the table repair); one from sync is written by the editor that made it.
    if (change?.docChanged && !isFromSync(change) && change.transaction.ops.some((op) => op.type === "remove_block")) {
      const { ops } = keptChartData(before, doc);
      if (ops.length > 0) controller.apply({ ops, actor: CHART_SOURCE_ACTOR, addToHistory: false });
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
