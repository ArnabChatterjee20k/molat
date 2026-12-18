// @vitest-environment happy-dom
import { chartBlock, MAX_INLINE_CSV_LENGTH, readCsv, renderChart, type ChartHover } from "@molat/charts";
import { createEditor } from "@molat/engine";
import type { Attrs, Block, Doc, Editor } from "@molat/engine";
import { mountView, type EditorView } from "@molat/view";
import { afterEach, describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { CHART_EDIT_EVENT, MolatChart } from "../src/index.ts";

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
    expect(timeFastest(run).ms).toBeLessThan(timeBudgetMs());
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

/** The chart's stage, tooltip and hover model, with the SVG given a size on screen equal to its viewBox. */
function hoverable(attrs: Attrs) {
  const element = chartElement(attrs);
  const root = element.shadowRoot!;
  const rendered = renderChart(readCsv(attrs.csv as string), attrs.spec);
  const hover: ChartHover = rendered.hover;
  root.querySelector("svg")!.getBoundingClientRect = () => new DOMRect(0, 0, rendered.width, rendered.height);
  const stage = root.querySelector<HTMLElement>(".stage")!;
  const tooltip = root.querySelector<HTMLElement>(".tooltip")!;
  const move = (x: number, y: number) => stage.dispatchEvent(new MouseEvent("pointermove", { clientX: x, clientY: y, bubbles: true }));
  const key = (name: string) => {
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
    stage.dispatchEvent(event);
    return event;
  };
  const focus = () => stage.dispatchEvent(new FocusEvent("focus"));
  return { element, root, stage, tooltip, hover, move, key, focus, text: () => tooltip.textContent ?? "" };
}

const lineSpec = { version: 1, type: "line", x: "Month", y: ["A", "B"] };
const lineCsv = "Month,A,B\n2024-01,1,2\n2024-02,3,1\n2024-03,2,5";

describe("the hover layer", () => {
  it("shows a crosshair and the values at the x under the pointer on a line chart", () => {
    const { root, tooltip, hover, move, text } = hoverable({ spec: lineSpec, csv: lineCsv });
    expect(tooltip.hidden).toBe(true);
    const column = hover.columns[1]!;
    move(column.x + 2, hover.plot!.y + 20);
    expect(tooltip.hidden).toBe(false);
    expect(text()).toContain(column.heading);
    expect(text()).toContain("A: 3");
    expect(text()).toContain("B: 1");
    expect(root.querySelector<HTMLElement>(".crosshair")!.hidden).toBe(false);
    expect(root.querySelectorAll(".dot")).toHaveLength(2);
    // Another x says another thing, and leaving the plot hides it all.
    move(hover.columns[2]!.x, hover.plot!.y + 20);
    expect(text()).toContain("B: 5");
    move(hover.plot!.x - 100, hover.plot!.y + 20);
    expect(tooltip.hidden).toBe(true);
    expect(root.querySelector<HTMLElement>(".crosshair")!.hidden).toBe(true);
    expect(root.querySelectorAll(".dot")).toHaveLength(0);
  });

  it("does not draw the chart again while the pointer moves", () => {
    const { root, hover, move } = hoverable({ spec: lineSpec, csv: lineCsv });
    const svg = root.querySelector("svg");
    for (const column of hover.columns) move(column.x, hover.plot!.y + 5);
    expect(root.querySelector("svg")).toBe(svg);
  });

  it("shows the mark under the pointer on bars, and nothing between them", () => {
    const { hover, move, text, tooltip } = hoverable({ spec, csv });
    const south = hover.marks[1]!;
    move(south.x + south.width / 2, south.y + south.height / 2);
    expect(text()).toContain("South");
    expect(text()).toContain("20");
    move(1, 1);
    expect(tooltip.hidden).toBe(true);
  });

  it("finds the slice under the pointer on a pie chart, by its shape", () => {
    const pie = { version: 1, type: "pie", x: "Region", y: ["Sales"] };
    const { hover, move, text, tooltip } = hoverable({ spec: pie, csv });
    const { cx, cy, outer, from, to } = hover.marks[1]!.sector!;
    const middle = (from + to) / 2;
    move(cx + Math.sin(middle) * outer * 0.5, cy - Math.cos(middle) * outer * 0.5);
    expect(text()).toContain(hover.marks[1]!.heading);
    move(cx + outer * 1.5, cy);
    expect(tooltip.hidden).toBe(true);
  });

  it("moves between marks with the arrow keys, Home and End, and Escape hides the tooltip", () => {
    const { stage, tooltip, key, focus, text } = hoverable({ spec, csv });
    expect(stage.getAttribute("tabindex")).toBe("0");
    focus();
    expect(text()).toContain("North");
    expect(key("ArrowRight").defaultPrevented).toBe(true);
    expect(text()).toContain("South");
    key("ArrowDown");
    expect(text()).toContain("East");
    key("ArrowRight");
    expect(text()).toContain("East");
    key("ArrowLeft");
    expect(text()).toContain("South");
    key("Home");
    expect(text()).toContain("North");
    key("ArrowUp");
    expect(text()).toContain("North");
    key("End");
    expect(text()).toContain("East");
    key("Escape");
    expect(tooltip.hidden).toBe(true);
    key("ArrowLeft");
    expect(tooltip.hidden).toBe(false);
  });

  it("moves between the x positions of a line chart with the keys", () => {
    const { root, key, focus, text } = hoverable({ spec: lineSpec, csv: lineCsv });
    focus();
    expect(text()).toContain("A: 1");
    key("ArrowRight");
    expect(text()).toContain("A: 3");
    key("End");
    expect(text()).toContain("B: 5");
    expect(root.querySelector<HTMLElement>(".crosshair")!.hidden).toBe(false);
  });

  it("sets text from the data as text, never as markup", () => {
    const hostile = '<img src=x onerror="alert(1)">';
    const data = `Name,Value\n"${hostile.replace(/"/g, '""')}",3\nb,4`;
    const { root, key, focus, text } = hoverable({ spec: { version: 1, type: "column", x: "Name", y: ["Value"] }, csv: data });
    focus();
    expect(text()).toContain(hostile);
    key("ArrowRight");
    key("ArrowLeft");
    expect(root.querySelector(".tooltip img")).toBeNull();
    expect(root.querySelector("img")).toBeNull();
    for (const node of root.querySelectorAll(".tooltip *")) {
      for (const name of node.getAttributeNames()) expect(name.startsWith("on"), name).toBe(false);
    }
  });

  it("is not a tab stop when the chart has no marks to move between", () => {
    const { stage } = hoverable({ spec: { version: 1, type: "table" }, csv });
    expect(stage.hasAttribute("tabindex")).toBe(false);
    const broken = chartElement({ spec, csv: "x".repeat(MAX_INLINE_CSV_LENGTH + 1) });
    expect(broken.shadowRoot!.querySelector(".stage")!.hasAttribute("tabindex")).toBe(false);
  });

  it("stays quiet about the marks' own titles, which remain for assistive tools", () => {
    const { root } = hoverable({ spec, csv });
    expect(root.querySelectorAll("svg path > title").length).toBeGreaterThan(0);
    expect(root.querySelector("style")!.textContent).toMatch(/\.chart svg \* \{ pointer-events: none/);
    expect(root.querySelector("style")!.textContent).not.toMatch(/transition|animation/);
  });
});

describe("stored data", () => {
  it("is drawn with its first row as the names, also when that row is only years", () => {
    const element = chartElement({ spec: { version: 1, type: "scatter", x: "2020", y: ["2021"] }, csv: "2020,2021\n1,2\n3,5\n" });
    const root = element.shadowRoot!;
    expect(root.querySelector("svg")).not.toBeNull();
    expect(root.querySelector(".message")).toBeNull();
  });
});

describe("Edit chart", () => {
  it("takes no taps while it is hidden, and takes them whenever it is shown", () => {
    const css = chartElement({ spec, csv }).shadowRoot!.querySelector("style")!.textContent!;
    expect(css).toMatch(/:host\(\[data-editable\]\) \.edit \{[^}]*opacity: 0; pointer-events: none;/);
    const shown = css.split("\n").filter((line) => /\.edit[^{]*\{[^}]*opacity: 1/.test(line));
    expect(shown.length).toBeGreaterThanOrEqual(2);
    for (const line of shown) expect(line).toContain("pointer-events: auto");
  });

  it("is offered only inside an editor's text box, and asks the editor's panel to open", () => {
    const element = chartElement({ spec, csv });
    element.setAttribute("data-block-id", "c");
    expect(element.hasAttribute("data-editable")).toBe(false);
    const surface = document.createElement("div");
    surface.className = "molat-editor-surface";
    document.body.append(surface);
    const inEditor = document.createElement("molat-chart") as MolatChart;
    surface.append(inEditor);
    inEditor.attrs = { spec, csv };
    inEditor.setAttribute("data-block-id", "c");
    expect(inEditor.hasAttribute("data-editable")).toBe(true);
    const heard: unknown[] = [];
    surface.addEventListener(CHART_EDIT_EVENT, (event) => heard.push((event as CustomEvent).detail));
    inEditor.shadowRoot!.querySelector<HTMLButtonElement>("button.edit")!.click();
    expect(heard).toEqual([{ blockId: "c" }]);
  });

  it("is asked for by Enter on the focused chart, and the arrow keys don't ask", () => {
    const { element, key } = hoverable({ spec, csv });
    element.setAttribute("data-block-id", "c");
    const heard: unknown[] = [];
    document.body.addEventListener(CHART_EDIT_EVENT, (event) => heard.push((event as CustomEvent).detail));
    key("ArrowRight");
    expect(heard).toEqual([]);
    expect(key("Enter").defaultPrevented).toBe(true);
    expect(heard).toEqual([{ blockId: "c" }]);
  });
});

describe("pressing the chart in an editor", () => {
  it("selects the block on the chart itself, like on its gutter, and leaves the Show data table's text alone", () => {
    const { el, editor } = mount({ blocks: [paragraph("p", "x"), chart("c")] });
    const element = el.querySelector("molat-chart") as MolatChart;
    const press = (target: Element) => {
      const event = new MouseEvent("mousedown", { button: 0, bubbles: true, composed: true, cancelable: true });
      target.dispatchEvent(event);
      return event;
    };
    const cell = element.shadowRoot!.querySelector(".data td")!;
    expect(press(cell).defaultPrevented).toBe(false);
    expect(editor.selection.kind).not.toBe("blocks");
    const onChart = press(element.shadowRoot!.querySelector(".stage")!);
    expect(onChart.defaultPrevented).toBe(true);
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
  });
});
