// Keeps the charts of an editor drawn from the tables they follow: when a document change touches a
// chart's source table, the chart gets the table as it is now.

import { type ChartSource, type ChartSourceState, findTableBlock, isChartSource, MAX_INLINE_CSV_LENGTH, parseChartSource, readChartSource, writeCsv } from "@molat/charts";
import { findBlock } from "@molat/engine";
import type { Block, EditorChange, EditorController, JsonValue, Operation } from "@molat/engine";
import type { MolatChart } from "./chart.ts";

/** What a chart's source was last read from: the same source attr and the same table block mean the same state. */
interface Reading {
  readonly sourceAttr: JsonValue;
  readonly table: Block | undefined;
  readonly state: ChartSourceState;
}

/**
 * Keeps the charts of a text box in step with their source tables: call `update` after a change of the document (with
 * the change when there is one), `stop` when the text box goes. When this editor's own change deletes a table, the
 * charts that followed it keep the table's last data (in the same undo step), so reloading shows what was last drawn.
 */
export interface ChartSourceFollower {
  update(change?: EditorChange): void;
  stop(): void;
}

/**
 * Gives every `<molat-chart>` in `surface` whose block has a `source` the state of that source, now
 * and on each `update`. A table that did not change since the last update is not read again.
 */
export function followChartSources(surface: HTMLElement, controller: EditorController): ChartSourceFollower {
  const readings = new WeakMap<Element, Reading>();

  function refresh(change?: EditorChange): void {
    const doc = controller.doc;
    // Only the editor that made the change writes the data down; a peer's editor gets it with the change.
    const isOwnChange = change !== undefined && change.docChanged && change.actor.kind === controller.actor.kind && change.actor.id === controller.actor.id;
    const keeps: Operation[] = [];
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
      if (isOwnChange && !table && last?.state.status === "ok") {
        const csv = writeCsv(last.state.table, { newline: "\n" });
        if (csv.length <= MAX_INLINE_CSV_LENGTH && csv !== block?.attrs?.csv) keeps.push({ type: "set_block", blockId: id, attrs: { ...block!.attrs, csv } });
      }
      const state = readChartSource(doc, source);
      readings.set(element, { sourceAttr, table, state });
      element.sourceState = state;
    }
    if (keeps.length > 0) controller.apply({ ops: keeps, actor: controller.actor, joinPreviousStep: true });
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
