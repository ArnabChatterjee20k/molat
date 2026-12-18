// Keeps the charts of an editor drawn from the tables they follow: when a document change touches a
// chart's source table, the chart gets the table as it is now.

import { type ChartSource, type ChartSourceState, findTableBlock, isChartSource, parseChartSource, readChartSource } from "@molat/charts";
import { findBlock } from "@molat/engine";
import type { Block, EditorController, JsonValue } from "@molat/engine";
import type { MolatChart } from "./chart.ts";

/** What a chart's source was last read from: the same source attr and the same table block mean the same state. */
interface Reading {
  readonly sourceAttr: JsonValue;
  readonly table: Block | undefined;
  readonly state: ChartSourceState;
}

/** Keeps the charts of a text box in step with their source tables: call `update` after a change of the document, `stop` when the text box goes. */
export interface ChartSourceFollower {
  update(): void;
  stop(): void;
}

/**
 * Gives every `<molat-chart>` in `surface` whose block has a `source` the state of that source, now
 * and on each `update`. A table that did not change since the last update is not read again.
 */
export function followChartSources(surface: HTMLElement, controller: EditorController): ChartSourceFollower {
  const readings = new WeakMap<Element, Reading>();

  function refresh(): void {
    const doc = controller.doc;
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
  }

  // A chart block the view draws later (a remote change, a first render) gets its state when its element joins.
  const observer = typeof MutationObserver === "function" ? new MutationObserver(refresh) : null;
  observer?.observe(surface, { childList: true, subtree: true });
  refresh();
  return {
    update: refresh,
    stop: () => observer?.disconnect(),
  };
}
