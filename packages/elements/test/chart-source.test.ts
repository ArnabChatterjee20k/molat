// @vitest-environment happy-dom
import { chartBlock } from "@molat/charts";
import { createEditor } from "@molat/engine";
import type { Block, Editor } from "@molat/engine";
import { mountView, type EditorView } from "@molat/view";
import { afterEach, describe, expect, it } from "vitest";
import { type ChartSourceFollower, followChartSources } from "../src/chart-sources.ts";
import { MolatChart } from "../src/index.ts";

const user = { kind: "user", id: "local" } as const;
const spec = { version: 1, type: "column", x: "Region", y: ["Sales"] };
const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const cell = (id: string, text: string, column: string, type = "table_cell"): Block => ({ id, type, attrs: { column }, children: [paragraph(`${id}p`, text)] });
const row = (id: string, texts: string[], header = false): Block => ({
  id,
  type: "table_row",
  ...(header ? { attrs: { header: true } } : {}),
  children: texts.map((text, c) => cell(`${id}c${c}`, text, `col${c}`, header ? "table_header" : "table_cell")),
});
const sales: Block = {
  id: "t",
  type: "table",
  children: [{ id: "col0", type: "table_column" }, { id: "col1", type: "table_column" }, row("h", ["Region", "Sales"], true), row("a", ["North", "10"]), row("b", ["South", "25"])],
};
const chart: Block = { id: "c", type: "chart", attrs: { spec, csv: "Region,Sales\nStale,1\n", source: { tableId: "t" } } };

let view: EditorView | undefined;
let follower: ChartSourceFollower | undefined;
afterEach(() => {
  follower?.stop();
  view?.destroy();
  follower = view = undefined;
  document.body.replaceChildren();
});

function mount(): { editor: Editor; chartElement: () => MolatChart } {
  const editor = createEditor({ blocks: [chartBlock], doc: { blocks: [sales, chart] }, actor: user });
  const el = document.createElement("div");
  document.body.append(el);
  view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, customBlocks: [chartBlock] });
  follower = followChartSources(el, editor);
  editor.subscribe((change) => change.docChanged && follower?.update(change));
  return { editor, chartElement: () => el.querySelector<MolatChart>("molat-chart")! };
}

const dataOf = (element: MolatChart): string => element.shadowRoot!.querySelector(".data")!.textContent!;
const noteOf = (element: MolatChart): { text: string; isShown: boolean } => {
  const note = element.shadowRoot!.querySelector<HTMLElement>(".source-note")!;
  return { text: note.textContent!, isShown: !note.hidden };
};

describe("a chart that follows a table", () => {
  it("draws the table, not the stored data, and redraws when a cell changes", () => {
    const { editor, chartElement } = mount();
    expect(dataOf(chartElement())).toContain("North");
    expect(dataOf(chartElement())).not.toContain("Stale");
    expect(noteOf(chartElement()).isShown).toBe(false);
    editor.apply({ ops: [{ type: "insert_inline", blockId: "bc1p", offset: 0, inlines: [{ text: "9" }] }], actor: user });
    expect(dataOf(chartElement())).toContain("925");
  });

  it("goes back with undo and forward with redo", () => {
    const { editor, chartElement } = mount();
    editor.apply({ ops: [{ type: "insert_inline", blockId: "bc1p", offset: 0, inlines: [{ text: "9" }] }], actor: user });
    expect(dataOf(chartElement())).toContain("925");
    editor.run("undo");
    expect(dataOf(chartElement())).not.toContain("925");
    expect(dataOf(chartElement())).toContain("25");
    editor.run("redo");
    expect(dataOf(chartElement())).toContain("925");
  });

  it("keeps the last data with a note when the table is deleted, and draws again when it comes back", () => {
    const { editor, chartElement } = mount();
    editor.apply({ ops: [{ type: "insert_inline", blockId: "bc1p", offset: 0, inlines: [{ text: "9" }] }], actor: user });
    editor.apply({ ops: [{ type: "remove_block", blockId: "t" }], actor: user });
    const element = chartElement();
    expect(noteOf(element)).toMatchObject({ isShown: true });
    expect(noteOf(element).text).toContain("missing");
    // The data from before the delete, edits included, still draws.
    expect(dataOf(element)).toContain("925");
    expect(element.shadowRoot!.querySelector(".chart svg")).not.toBeNull();
    editor.run("undo");
    expect(noteOf(chartElement()).isShown).toBe(false);
  });

  it("writes the table's last data into the chart when the table is deleted, in the same undo step", () => {
    const { editor } = mount();
    editor.apply({ ops: [{ type: "insert_inline", blockId: "bc1p", offset: 0, inlines: [{ text: "9" }] }], actor: user });
    editor.apply({ ops: [{ type: "remove_block", blockId: "t" }], actor: user });
    const stored = () => editor.doc.blocks.find((block) => block.id === "c")!.attrs!.csv;
    expect(stored()).toBe("Region,Sales\nNorth,10\nSouth,925\n");
    // One undo brings the table back and the chart's data as it was before the delete.
    editor.run("undo");
    expect(editor.doc.blocks.some((block) => block.id === "t")).toBe(true);
    expect(stored()).toBe("Region,Sales\nStale,1\n");
  });

  it("does not write a peer's delete down, and both documents agree once the writer's change arrives", () => {
    const { editor } = mount();
    const peerActor = { kind: "user", id: "peer" } as const;
    const peer = createEditor({ blocks: [chartBlock], doc: { blocks: [sales, chart] }, actor: peerActor });
    const peerElement = document.createElement("div");
    document.body.append(peerElement);
    const peerView = mountView(peerElement, peer, { input: "contenteditable", schema: peer.schema.spec, customBlocks: [chartBlock] });
    const peerFollower = followChartSources(peerElement, peer);
    const heard: string[] = [];
    peer.subscribe((change) => {
      heard.push(change.actor.id);
      if (change.docChanged) peerFollower.update(change);
    });
    editor.subscribe((change) => {
      if (change.actor.id === "local") peer.applyRemote(change.transaction);
    });
    editor.apply({ ops: [{ type: "remove_block", blockId: "t" }], actor: user });
    // The delete and the writer's data change both arrive from "local"; the peer made none of its own.
    expect(heard).toEqual(["local", "local"]);
    expect(peer.doc).toEqual(editor.doc);
    expect(peer.doc.blocks.find((block) => block.id === "c")!.attrs!.csv).toBe("Region,Sales\nNorth,10\nSouth,25\n");
    peerFollower.stop();
    peerView.destroy();
  });

  it("keeps the last data with a note when a chosen column leaves the header", () => {
    const { editor, chartElement } = mount();
    editor.apply({ ops: [{ type: "set_block", blockId: "c", attrs: { ...chart.attrs, source: { tableId: "t", columns: ["Region", "Sales"] } } }], actor: user });
    expect(noteOf(chartElement()).isShown).toBe(false);
    editor.apply({ ops: [{ type: "remove_inline", blockId: "hc1p", offset: 0, length: 5 }], actor: user });
    expect(noteOf(chartElement())).toMatchObject({ isShown: true });
    expect(noteOf(chartElement()).text).toContain("Sales");
    expect(dataOf(chartElement())).toContain("North");
  });

  it("shows the note and the stored data for a table that was already missing when the document loaded", () => {
    const editor = createEditor({ blocks: [chartBlock], doc: { blocks: [paragraph("p", "x"), chart] }, actor: user });
    const el = document.createElement("div");
    document.body.append(el);
    view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, customBlocks: [chartBlock] });
    follower = followChartSources(el, editor);
    const element = el.querySelector<MolatChart>("molat-chart")!;
    expect(noteOf(element).isShown).toBe(true);
    expect(dataOf(element)).toContain("Stale");
  });

  it("does not read the table again for a change elsewhere in the document", () => {
    const { editor, chartElement } = mount();
    const element = chartElement();
    const state = element.sourceState;
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: paragraph("p", "hello") }], actor: user });
    expect(chartElement().sourceState).toBe(state);
  });

  it("stops following a chart when its block loses the source", () => {
    const { editor, chartElement } = mount();
    editor.apply({ ops: [{ type: "set_block", blockId: "c", attrs: { spec, csv: "Region,Sales\nStale,1\n" } }], actor: user });
    expect(chartElement().sourceState).toBeNull();
    expect(dataOf(chartElement())).toContain("Stale");
  });
});
