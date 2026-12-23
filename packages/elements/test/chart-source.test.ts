// @vitest-environment happy-dom
import { chartBlock } from "@molat/charts";
import { createEditor } from "@molat/engine";
import type { Block, Editor } from "@molat/engine";
import { mountView, type EditorView } from "@molat/view";
import { afterEach, describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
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

describe("a chart that follows a URL", () => {
  it("draws the data the block stores, without a note", () => {
    const { editor, chartElement } = mount();
    editor.apply({ ops: [{ type: "set_block", blockId: "c", attrs: { spec, csv: "Region,Sales\nWest,7\n", source: { url: "https://data.example/sales.csv" } } }], actor: user });
    expect(dataOf(chartElement())).toContain("West");
    expect(chartElement().sourceState).toBeNull();
    expect(noteOf(chartElement()).isShown).toBe(false);
  });
});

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

  it("writes the table's last data into the chart when the table is deleted, and keeps it when the delete is undone", () => {
    const { editor } = mount();
    editor.apply({ ops: [{ type: "insert_inline", blockId: "bc1p", offset: 0, inlines: [{ text: "9" }] }], actor: user });
    editor.apply({ ops: [{ type: "remove_block", blockId: "t" }], actor: user });
    const stored = () => editor.doc.blocks.find((block) => block.id === "c")!.attrs!.csv;
    expect(stored()).toBe("Region,Sales\nNorth,10\nSouth,925\n");
    // The table comes back with its data, and the chart follows it again.
    editor.run("undo");
    expect(editor.doc.blocks.some((block) => block.id === "t")).toBe(true);
    expect(stored()).toBe("Region,Sales\nNorth,10\nSouth,925\n");
  });

  it("writes the data down for a change by an agent actor, with or without an undo step", () => {
    const agent = { kind: "agent", id: "writer" } as const;
    for (const addToHistory of [true, false]) {
      const { editor } = mount();
      editor.apply({ ops: [{ type: "remove_block", blockId: "t" }], actor: agent, addToHistory });
      expect(editor.doc.blocks.find((block) => block.id === "c")!.attrs!.csv).toBe("Region,Sales\nNorth,10\nSouth,25\n");
      follower?.stop();
      view?.destroy();
      document.body.replaceChildren();
    }
  });

  it("writes the data down for a removal by a system actor other than sync, such as a stream or the table repair", () => {
    for (const id of ["stream-s1", "table-repair"]) {
      const { editor } = mount();
      editor.apply({ ops: [{ type: "remove_block", blockId: "t" }], actor: { kind: "system", id }, addToHistory: false });
      expect(editor.doc.blocks.find((block) => block.id === "c")!.attrs!.csv, id).toBe("Region,Sales\nNorth,10\nSouth,25\n");
      follower?.stop();
      view?.destroy();
      document.body.replaceChildren();
    }
  });

  it("does not take away the redo stack: undoing the insert of a followed table writes the data outside the history", () => {
    const editor = createEditor({ blocks: [chartBlock], doc: { blocks: [paragraph("p", "x"), chart] }, actor: user });
    const el = document.createElement("div");
    document.body.append(el);
    view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, customBlocks: [chartBlock] });
    follower = followChartSources(el, editor);
    editor.subscribe((change) => change.docChanged && follower?.update(change));
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: sales }], actor: user });
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc.blocks.some((block) => block.id === "t")).toBe(false);
    expect(editor.doc.blocks.find((block) => block.id === "c")!.attrs!.csv).toBe("Region,Sales\nNorth,10\nSouth,25\n");
    expect(editor.can("redo")).toBe(true);
    expect(editor.run("redo").ok).toBe(true);
    expect(editor.doc.blocks.some((block) => block.id === "t")).toBe(true);
  });

  it("writes the data as its own actor, so suggestion mode does not turn it into a suggestion", () => {
    const editor = createEditor({ blocks: [chartBlock], doc: { blocks: [paragraph("p", "x"), chart] }, actor: user });
    const el = document.createElement("div");
    document.body.append(el);
    view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, customBlocks: [chartBlock] });
    follower = followChartSources(el, editor);
    const actors: string[] = [];
    editor.subscribe((change) => {
      actors.push(change.actor.id);
      if (change.docChanged) follower?.update(change);
    });
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: sales }], actor: user });
    expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
    // An undo is not rewritten as a suggestion; it removes the table, and the data is written next to it.
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc.blocks.some((block) => block.id === "t")).toBe(false);
    expect(editor.doc.blocks.find((block) => block.id === "c")!.attrs!.csv).toBe("Region,Sales\nNorth,10\nSouth,25\n");
    expect(actors.at(-1)).toBe("chart-source");
  });

  it("reads a large table once for thousands of charts that choose other columns, within the time budget", () => {
    const names = Array.from({ length: 8 }, (_, c) => `c${c}`);
    const rows = [names, ...Array.from({ length: 1_000 }, (_, r) => names.map((_, c) => (`${r}`.padStart(4, "0") + "x".repeat(26) + (c % 10)).slice(0, 30)))];
    const big = { ...sales, id: "big", children: [...names.map((_, c): Block => ({ id: `bigc${c}`, type: "table_column" })), ...rows.map((row, r): Block => ({ id: `bigr${r}`, type: "table_row", ...(r === 0 ? { attrs: { header: true } } : {}), children: row.map((text, c) => cell(`bigr${r}c${c}`, text, `bigc${c}`, r === 0 ? "table_header" : "table_cell")) })) ] };
    // Most column lists name a column the table lacks: they give no CSV to charge, so only reading the table once keeps them cheap.
    const lists = Array.from({ length: 3_000 }, (_, i) => (i % 100 === 0 ? [names[(i / 100) % 8]!, names[(i / 100 + 1 + Math.floor(i / 800)) % 8]!] : [names[i % 8]!, `missing${i}`]));
    const charts = lists.map((columns, i): Block => ({ id: `k${i}`, type: "chart", attrs: { spec: { version: 1, type: "table" }, csv: "a,b\n1,2\n", source: { tableId: "big", columns } } }));
    const deleteBig = (): number => {
      const editor = createEditor({ blocks: [chartBlock], doc: { blocks: [big, ...charts] }, actor: user });
      const surface = document.createElement("div");
      document.body.append(surface);
      const own = followChartSources(surface, editor);
      editor.subscribe((change) => change.docChanged && own.update(change));
      const start = performance.now();
      editor.apply({ ops: [{ type: "remove_block", blockId: "big" }], actor: user });
      const ms = performance.now() - start;
      const written = editor.doc.blocks.filter((block) => block.type === "chart" && block.attrs?.csv !== "a,b\n1,2\n").length;
      own.stop();
      expect(written).toBeGreaterThan(0);
      expect(written).toBeLessThan(charts.length);
      return ms;
    };
    deleteBig(); // warm-up
    expect(Math.min(deleteBig(), deleteBig())).toBeLessThan(timeBudgetMs());
  });

  it("finds the charts in the document, so a chart that is not drawn gets the data too", () => {
    const filler = Array.from({ length: 1_200 }, (_, i) => paragraph(`f${i}`, "filler"));
    const editor = createEditor({ blocks: [chartBlock], doc: { blocks: [sales, ...filler.slice(0, 600), chart, ...filler.slice(600)] }, actor: user });
    // No view at all: the follower has no chart element to look at.
    const surface = document.createElement("div");
    document.body.append(surface);
    follower = followChartSources(surface, editor);
    editor.subscribe((change) => change.docChanged && follower?.update(change));
    editor.apply({ ops: [{ type: "remove_block", blockId: "t" }], actor: user });
    expect(editor.doc.blocks.find((block) => block.id === "c")!.attrs!.csv).toBe("Region,Sales\nNorth,10\nSouth,25\n");
  });

  it.each([
    ["the sync actor", { kind: "system", id: "sync" }],
    ["the person who made it", { kind: "user", id: "ana" }],
    ["this editor's own actor, from another tab", { kind: "user", id: "peer" }],
  ] as const)("does not write a change that arrives through sync as %s, and both documents agree once the writer's change arrives", (_, actor) => {
    const { editor } = mount();
    const peer = createEditor({ blocks: [chartBlock], doc: { blocks: [sales, chart] }, actor: { kind: "user", id: "peer" } });
    const peerElement = document.createElement("div");
    document.body.append(peerElement);
    const peerView = mountView(peerElement, peer, { input: "contenteditable", schema: peer.schema.spec, customBlocks: [chartBlock] });
    const peerFollower = followChartSources(peerElement, peer);
    const heard: string[] = [];
    peer.subscribe((change) => {
      heard.push(change.actor.id);
      if (change.docChanged) peerFollower.update(change);
    });
    // As the sync binding delivers them, outside the history.
    editor.subscribe((change) => {
      peer.applyRemote({ ops: change.transaction.ops, actor, addToHistory: false });
    });
    editor.apply({ ops: [{ type: "remove_block", blockId: "t" }], actor: user });
    expect(heard).toEqual([actor.id, actor.id]);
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
