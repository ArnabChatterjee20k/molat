// @vitest-environment happy-dom
import { chartBlock, MAX_INLINE_CSV_LENGTH } from "@molat/charts";
import { createEditor } from "@molat/engine";
import type { Attrs, Block, Doc, Editor } from "@molat/engine";
import { mountView, type EditorView } from "@molat/view";
import { afterEach, describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { MolatChart } from "../src/index.ts";

const user = { kind: "user", id: "local" } as const;
const spec = { version: 1, type: "column", x: "Region", y: ["Sales"], title: "Sales by region" };
const csv = "Region,Sales\nNorth,10\nSouth,20\nEast,15";
const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const chart = (id: string, attrs: Attrs = { spec, csv }): Block => ({ id, type: "chart", attrs });

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function chartElement(attrs: Attrs): MolatChart {
  const element = document.createElement("molat-chart");
  document.body.append(element);
  element.attrs = attrs;
  return element;
}

function mount(doc: Doc): { el: HTMLElement; editor: Editor } {
  const editor = createEditor({ blocks: [chartBlock], doc, actor: user });
  const el = document.createElement("div");
  document.body.append(el);
  view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, customBlocks: [chartBlock] });
  return { el, editor };
}

describe("<molat-chart>", () => {
  it("draws the SVG and puts the data table behind a Show data disclosure", () => {
    const root = chartElement({ spec, csv }).shadowRoot!;
    const svg = root.querySelector(".chart svg")!;
    expect(svg.getAttribute("role")).toBe("img");
    expect(svg.querySelector("title")!.textContent).toContain("Sales by region");
    expect(root.querySelector("summary")!.textContent).toBe("Show data");
    const table = root.querySelector("details .data table")!;
    expect(table.querySelectorAll("tbody tr")).toHaveLength(3);
    expect(table.textContent).toContain("North");
    expect(root.querySelector("details")!.open).toBe(false);
  });

  it("draws again when the attrs change, and keeps the disclosure open when they don't", () => {
    const element = chartElement({ spec, csv });
    const root = element.shadowRoot!;
    root.querySelector("details")!.open = true;
    const svg = root.querySelector("svg");
    element.attrs = { spec: { ...spec }, csv };
    expect(root.querySelector("svg")).toBe(svg);
    expect(root.querySelector("details")!.open).toBe(true);
    element.attrs = { spec: { ...spec, title: "Other title" }, csv: csv + "\nWest,5" };
    expect(root.querySelector("svg")!.querySelector("title")!.textContent).toContain("Other title");
    expect(root.querySelectorAll("tbody tr")).toHaveLength(4);
  });

  it("uses the theme attribute", () => {
    const element = chartElement({ spec, csv });
    const light = element.shadowRoot!.querySelector(".chart")!.innerHTML;
    element.setAttribute("theme", "dark");
    expect(element.shadowRoot!.querySelector(".chart")!.innerHTML).not.toBe(light);
  });

  it("escapes hostile column names, cells and titles", () => {
    const hostile = '"><script>alert(1)</script><img src=x onerror=alert(1)>';
    const element = chartElement({
      spec: { version: 1, type: "column", x: "Label", y: ["Value"], title: hostile, caption: hostile, alt: hostile },
      csv: `Label,Value\n"${hostile.replace(/"/g, '""')}",3\nb,4`,
    });
    const root = element.shadowRoot!;
    expect(root.querySelector("script")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    for (const node of root.querySelectorAll("*")) {
      for (const name of node.getAttributeNames()) expect(name.startsWith("on"), `${node.localName}[${name}]`).toBe(false);
    }
    expect(root.querySelector(".data")!.textContent).toContain(hostile);
  });

  it("shows a plain message when the data or spec can't be drawn", () => {
    for (const attrs of [{ spec, csv: 'Region,Sales\n"unclosed,1' }, { spec: { ...spec, x: "Missing" }, csv }, { spec: { version: 9, type: "column" }, csv }, { spec, csv: "x".repeat(MAX_INLINE_CSV_LENGTH + 1) }, {}]) {
      const root = chartElement(attrs as Attrs).shadowRoot!;
      expect(root.querySelector("svg")).toBeNull();
      expect(root.querySelector("[role=alert]")!.textContent).toMatch(/^This chart can't be drawn: /);
      expect(root.querySelector("details")!.hidden).toBe(true);
    }
  });

  it("draws hostile data within the time budget, or shows a message", () => {
    const texts = ['"'.repeat(MAX_INLINE_CSV_LENGTH), ",".repeat(MAX_INLINE_CSV_LENGTH), "a\n" + '""'.repeat(MAX_INLINE_CSV_LENGTH / 4)];
    const run = () => {
      for (const text of texts) chartElement({ spec, csv: text });
      document.body.replaceChildren();
    };
    run(); // warm-up
    const start = performance.now();
    run();
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
  });
});

describe("the chart block in the editor", () => {
  it("renders as a non-editable atom with the chart inside", () => {
    const { el } = mount({ blocks: [paragraph("p", "before"), chart("c")] });
    const element = el.querySelector("molat-chart") as MolatChart;
    expect(element.shadowRoot!.querySelector("svg")).not.toBeNull();
    expect(element.attrs).toEqual({ spec, csv });
    expect(element.shadowRoot!.querySelector("style")!.textContent).not.toMatch(/transition/);
  });

  it("is selected by a click in its gutter, and a click on Show data is left to the disclosure", () => {
    const { el, editor } = mount({ blocks: [paragraph("p", "x"), chart("c")] });
    const element = el.querySelector("molat-chart") as MolatChart;
    const onSummary = new MouseEvent("mousedown", { button: 0, bubbles: true, composed: true, cancelable: true });
    element.shadowRoot!.querySelector("summary")!.dispatchEvent(onSummary);
    expect(onSummary.defaultPrevented).toBe(false);
    const onGutter = new MouseEvent("mousedown", { button: 0, bubbles: true, composed: true, cancelable: true });
    element.dispatchEvent(onGutter);
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
    expect(element.classList.contains("molat-selected")).toBe(true);
  });

  it("is deleted with the selection, and undo brings it back", () => {
    const { el, editor } = mount({ blocks: [paragraph("p", "x"), chart("c")] });
    editor.apply({ ops: [], actor: user, selectionAfter: { kind: "blocks", blockIds: ["c"] }, addToHistory: false });
    expect(editor.run("deleteSelection").ok).toBe(true);
    expect(editor.doc.blocks.map((b) => b.type)).not.toContain("chart");
    expect(el.querySelector("molat-chart")).toBeNull();
    editor.run("undo");
    expect(editor.doc.blocks.map((b) => b.type)).toContain("chart");
    expect(el.querySelector("molat-chart")).not.toBeNull();
  });

  it("is inserted by the command and shows up in the view, and undo removes it", () => {
    const { el, editor } = mount({ blocks: [paragraph("p", "x")] });
    expect(editor.run("insertChart", { sample: true }).ok).toBe(true);
    expect(el.querySelector("molat-chart")!.shadowRoot!.querySelector("svg")).not.toBeNull();
    editor.run("undo");
    expect(el.querySelector("molat-chart")).toBeNull();
  });
});
