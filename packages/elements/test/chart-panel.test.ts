// @vitest-environment happy-dom
import { chartBlock, MAX_INLINE_CSV_LENGTH, readCsv, renderChart } from "@molat/charts";
import { createEditor } from "@molat/engine";
import type { Attrs, Block, Editor } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { CHART_EDIT_EVENT, specForType, type MolatChartPanel } from "../src/index.ts";
import { cleanup, settle } from "./dom.ts";

const user = { kind: "user", id: "local" } as const;
const spec = { version: 1, type: "column", x: "Region", y: ["Sales"], title: "Sales by region" };
const csv = "Region,Sales,Costs\nNorth,10,5\nSouth,20,8\nEast,15,6\n";
const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const chart = (id: string, attrs: Attrs = { spec, csv }): Block => ({ id, type: "chart", attrs });

afterEach(cleanup);

async function setup() {
  const editor: Editor = createEditor({ blocks: [chartBlock], doc: { blocks: [paragraph("p", "x"), chart("c")] }, actor: user });
  const root = document.createElement("div");
  root.innerHTML = `<div id="surface"></div><molat-chart-panel surface="surface"></molat-chart-panel>`;
  document.body.append(root);
  const panel = root.querySelector("molat-chart-panel") as MolatChartPanel;
  panel.controller = editor;
  await settle();
  return { editor, panel, surface: root.querySelector<HTMLElement>("#surface")! };
}

const content = () => document.querySelector<HTMLElement>(".molat-chart-panel-content")!;
type Field = HTMLElement & { value: string; checked: boolean; options: HTMLOptionsCollection; selectedIndex: number };
const field = (name: string) => content().querySelector<Field>(`[data-field="${name}"]`)!;
const csvField = () => content().querySelector<HTMLTextAreaElement>("textarea")!;
const errorLine = () => content().querySelector<HTMLElement>(".molat-chart-error")!;
const applyButton = () => content().querySelector<HTMLButtonElement>('[data-action="apply"]')!;
const typeButton = (type: string) => content().querySelector<HTMLButtonElement>(`button[data-type="${type}"]`)!;
const submit = () => content().querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
const typeCsv = (text: string) => {
  csvField().value = text;
  csvField().dispatchEvent(new Event("input", { bubbles: true }));
};
const typeInto = (name: string, value: string) => {
  field(name).value = value;
  field(name).dispatchEvent(new Event("input", { bubbles: true }));
};
const choose = (name: string, value: string) => {
  field(name).value = value;
  field(name).dispatchEvent(new Event("change", { bubbles: true }));
};
const attrsOf = (editor: Editor) => editor.doc.blocks[1]!.attrs as { spec: Record<string, unknown>; csv: string };

async function open(panel: MolatChartPanel, blockId = "c") {
  expect(panel.edit(blockId)).toBe(true);
  await settle();
  expect(panel.isEditing).toBe(true);
}

describe("<molat-chart-panel>", () => {
  it("opens on a chart with its data, mapping and style filled in, and a preview for each type it can draw", async () => {
    const { panel } = await setup();
    await open(panel);
    expect(csvField().value).toBe(csv);
    expect(typeButton("column").getAttribute("aria-pressed")).toBe("true");
    expect(typeButton("bar").getAttribute("aria-pressed")).toBe("false");
    const x = field("x");
    expect(x.options[x.selectedIndex]!.textContent).toBe("Region");
    const checked = [...content().querySelectorAll<HTMLInputElement>('input[data-field="y"]')].filter((box) => box.checked).map((box) => box.nextElementSibling!.textContent);
    expect(checked).toEqual(["Sales"]);
    expect(field("title").value).toBe("Sales by region");
    expect(content().querySelectorAll(".molat-chart-preview svg").length).toBeGreaterThanOrEqual(3);
    expect(applyButton().disabled).toBe(false);
    expect(errorLine().hidden).toBe(true);
  });

  it("does not open for a block that isn't a chart, or without a chart selected", async () => {
    const { panel } = await setup();
    expect(panel.edit("p")).toBe(false);
    expect(panel.edit("nope")).toBe(false);
    expect(panel.edit()).toBe(false);
    expect(panel.isEditing).toBe(false);
  });

  it("changes the type, keeping the title, and Apply is one undo step", async () => {
    const { panel, editor } = await setup();
    await open(panel);
    typeButton("bar").click();
    expect(typeButton("bar").getAttribute("aria-pressed")).toBe("true");
    expect(typeButton("column").getAttribute("aria-pressed")).toBe("false");
    // Nothing changes in the document until Apply.
    expect(attrsOf(editor).spec.type).toBe("column");
    submit();
    await settle();
    expect(panel.isEditing).toBe(false);
    expect(attrsOf(editor)).toEqual({ spec: { ...spec, type: "bar" }, csv });
    editor.run("undo");
    expect(attrsOf(editor)).toEqual({ spec, csv });
    editor.run("redo");
    expect(attrsOf(editor).spec.type).toBe("bar");
  });

  it("changes the mapping: another x, more values, a split into series", async () => {
    const { panel, editor } = await setup();
    await open(panel);
    const costs = [...content().querySelectorAll<HTMLInputElement>('input[data-field="y"]')].find((box) => box.nextElementSibling!.textContent === "Costs")!;
    costs.checked = true;
    costs.dispatchEvent(new Event("change", { bubbles: true }));
    expect(errorLine().hidden).toBe(true);
    submit();
    await settle();
    expect(attrsOf(editor).spec.y).toEqual(["Sales", "Costs"]);

    await open(panel);
    const sales = [...content().querySelectorAll<HTMLInputElement>('input[data-field="y"]')].find((box) => box.nextElementSibling!.textContent === "Sales")!;
    sales.checked = false;
    sales.dispatchEvent(new Event("change", { bubbles: true }));
    submit();
    await settle();
    expect(attrsOf(editor).spec.y).toEqual(["Costs"]);
  });

  it("changes the style: title, axis titles, legend, palette, labels and a colour from the palette", async () => {
    const { panel, editor } = await setup();
    await open(panel);
    typeInto("title", "Revenue");
    typeInto("axisX", "Where");
    typeInto("axisY", "How much");
    choose("legend", "bottom");
    choose("palette", "sequential");
    field("labels").checked = true;
    field("labels").dispatchEvent(new Event("change", { bubbles: true }));
    const color = content().querySelector<HTMLButtonElement>('button[data-series="Sales"][data-color]')!.dataset.color!;
    content().querySelector<HTMLButtonElement>(`button[data-series="Sales"][data-color="${color}"]`)!.click();
    // The row is drawn again, with the choice marked.
    expect(content().querySelector(`button[data-series="Sales"][data-color="${color}"]`)!.getAttribute("aria-pressed")).toBe("true");
    expect(content().querySelector('button[data-series="Sales"]:not([data-color])')!.getAttribute("aria-pressed")).toBe("false");
    submit();
    await settle();
    expect(attrsOf(editor).spec).toMatchObject({
      title: "Revenue",
      axes: { x: { title: "Where" }, y: { title: "How much" } },
      legend: "bottom",
      palette: "sequential",
      labels: true,
      colors: { Sales: color },
    });

    // Back to the defaults leaves no empty fields behind.
    await open(panel);
    typeInto("title", "");
    typeInto("axisX", "");
    typeInto("axisY", "");
    choose("legend", "auto");
    choose("palette", "categorical");
    field("labels").checked = false;
    field("labels").dispatchEvent(new Event("change", { bubbles: true }));
    content().querySelector<HTMLButtonElement>('button[data-series="Sales"]:not([data-color])')!.click();
    submit();
    await settle();
    expect(attrsOf(editor).spec).toEqual({ version: 1, type: "column", x: "Region", y: ["Sales"] });
  });

  it("keeps spec fields it doesn't know and axis settings it doesn't edit", async () => {
    const { panel, editor } = await setup();
    editor.run("updateChart", { blockId: "c", spec: { ...spec, futureField: { a: 1 }, axes: { y: { scale: "linear", title: "Old" } } } });
    await open(panel);
    typeInto("axisY", "New");
    submit();
    await settle();
    expect(attrsOf(editor).spec).toMatchObject({ futureField: { a: 1 }, axes: { y: { scale: "linear", title: "New" } } });
  });

  it("discards everything on Cancel, and starts from the block again next time", async () => {
    const { panel, editor } = await setup();
    await open(panel);
    typeInto("title", "Draft");
    typeCsv("Region,Sales\nWest,1");
    typeButton("bar").click();
    content().querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click();
    await settle();
    expect(panel.isEditing).toBe(false);
    expect(attrsOf(editor)).toEqual({ spec, csv });
    await open(panel);
    expect(csvField().value).toBe(csv);
    expect(field("title").value).toBe("Sales by region");
    expect(typeButton("column").getAttribute("aria-pressed")).toBe("true");
  });

  it("shows invalid CSV inline, turns Apply off, and applies nothing until it is fixed", async () => {
    const { panel, editor } = await setup();
    await open(panel);
    typeCsv('Region,Sales\n"unclosed,1');
    expect(errorLine().hidden).toBe(false);
    expect(errorLine().textContent!.length).toBeGreaterThan(0);
    expect(csvField().getAttribute("aria-invalid")).toBe("true");
    expect(applyButton().disabled).toBe(true);
    expect(typeButton("bar").disabled).toBe(true);
    submit();
    await settle();
    expect(panel.isEditing).toBe(true);
    expect(attrsOf(editor)).toEqual({ spec, csv });

    typeCsv("Region,Sales\nWest,1\nEast,2");
    expect(errorLine().hidden).toBe(true);
    expect(csvField().hasAttribute("aria-invalid")).toBe(false);
    expect(applyButton().disabled).toBe(false);
    submit();
    await settle();
    expect(attrsOf(editor).csv).toBe("Region,Sales\nWest,1\nEast,2\n");
  });

  it("changes the chart's settings to fit new data that no longer has its columns, and says so", async () => {
    const { panel, editor } = await setup();
    await open(panel);
    typeCsv("Team,Count\nA,1\nB,2");
    expect(errorLine().hidden).toBe(true);
    expect(content().querySelector<HTMLElement>(".molat-chart-note")!.hidden).toBe(false);
    expect(applyButton().disabled).toBe(false);
    submit();
    await settle();
    expect(attrsOf(editor).spec).toMatchObject({ type: "column", x: "Team", y: ["Count"], title: "Sales by region" });
  });

  it("shows a mapping that can't be drawn, with Apply off, and recovers when it is fixed", async () => {
    const { panel } = await setup();
    await open(panel);
    const sales = [...content().querySelectorAll<HTMLInputElement>('input[data-field="y"]')].find((box) => box.nextElementSibling!.textContent === "Sales")!;
    sales.checked = false;
    sales.dispatchEvent(new Event("change", { bubbles: true }));
    expect(errorLine().hidden).toBe(false);
    expect(errorLine().textContent).toMatch(/^This chart can't be drawn/);
    expect(applyButton().disabled).toBe(true);
    sales.checked = true;
    sales.dispatchEvent(new Event("change", { bubbles: true }));
    expect(errorLine().hidden).toBe(true);
    expect(applyButton().disabled).toBe(false);
  });

  it("keeps a collaborator's change to the data when only the title is edited, and the other way round", async () => {
    const { panel, editor } = await setup();
    await open(panel);
    expect(editor.run("updateChart", { blockId: "c", csv: "Region,Sales,Costs\nWest,1,1" }).ok).toBe(true);
    typeInto("title", "Mine");
    submit();
    await settle();
    expect(attrsOf(editor)).toEqual({ spec: { ...spec, title: "Mine" }, csv: "Region,Sales,Costs\nWest,1,1\n" });

    await open(panel);
    expect(editor.run("updateChart", { blockId: "c", spec: { ...spec, title: "Theirs" } }).ok).toBe(true);
    typeCsv("Region,Sales,Costs\nEast,2,2");
    submit();
    await settle();
    expect(attrsOf(editor)).toEqual({ spec: { ...spec, title: "Theirs" }, csv: "Region,Sales,Costs\nEast,2,2\n" });
  });

  it("gives the text box focus back after Apply, Cancel and Escape", async () => {
    const { panel, editor } = await setup();
    let focused = 0;
    editor.focus = () => {
      focused++;
    };
    await open(panel);
    typeInto("title", "Applied");
    submit();
    await settle();
    expect(focused).toBe(1);

    await open(panel);
    content().querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click();
    await settle();
    expect(focused).toBe(2);

    await open(panel);
    (document.querySelector("ui-popover") as HTMLElement & { api: { setOpen(open: boolean, options: { reason: string }): boolean } }).api.setOpen(false, { reason: "escape-key" });
    await settle();
    expect(panel.isEditing).toBe(false);
    expect(focused).toBe(3);
  });

  it("opens a chart whose header is only years, and applies a title change", async () => {
    const { panel, editor } = await setup();
    const years = "2020,2021\n1,2\n3,5\n";
    const yearsSpec = { version: 1, type: "scatter", x: "2020", y: ["2021"] };
    editor.apply({ ops: [{ type: "set_block", blockId: "c", attrs: { spec: yearsSpec, csv: years } }], actor: user });
    await open(panel);
    expect(errorLine().hidden).toBe(true);
    expect(applyButton().disabled).toBe(false);
    typeInto("title", "Years");
    submit();
    await settle();
    expect(attrsOf(editor)).toEqual({ spec: { ...yearsSpec, title: "Years" }, csv: years });
  });

  it("opens from Enter on a selected chart, and not on anything else", async () => {
    const { panel, editor, surface } = await setup();
    const enter = () => {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      surface.dispatchEvent(event);
      return event;
    };
    editor.apply({ ops: [], actor: user, selectionAfter: { kind: "blocks", blockIds: ["p"] }, addToHistory: false });
    expect(enter().defaultPrevented).toBe(false);
    editor.apply({ ops: [], actor: user, selectionAfter: { kind: "text", anchor: { blockId: "p", offset: 0 }, head: { blockId: "p", offset: 0 } }, addToHistory: false });
    expect(enter().defaultPrevented).toBe(false);
    expect(panel.isEditing).toBe(false);
    editor.apply({ ops: [], actor: user, selectionAfter: { kind: "blocks", blockIds: ["c"] }, addToHistory: false });
    expect(enter().defaultPrevented).toBe(true);
    await settle();
    expect(panel.isEditing).toBe(true);
  });

  it("opens when the chart asks to be edited", async () => {
    const { panel, surface } = await setup();
    const inside = document.createElement("span");
    surface.append(inside);
    inside.dispatchEvent(new CustomEvent(CHART_EDIT_EVENT, { bubbles: true, composed: true, detail: { blockId: "p" } }));
    await settle();
    expect(panel.isEditing).toBe(false);
    inside.dispatchEvent(new CustomEvent(CHART_EDIT_EVENT, { bubbles: true, composed: true, detail: { blockId: "c" } }));
    await settle();
    expect(panel.isEditing).toBe(true);
  });

  it("opens without animation from the keyboard, and animates from a pointer", async () => {
    const { panel } = await setup();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await open(panel);
    expect(content().hasAttribute("data-molat-instant")).toBe(true);
    content().querySelector<HTMLButtonElement>('[data-action="cancel"]')!.click();
    await settle();
    document.dispatchEvent(new Event("pointerdown"));
    await open(panel);
    expect(content().hasAttribute("data-molat-instant")).toBe(false);
  });

  it("answers worst-case data with its own message within the time budget", async () => {
    const { panel } = await setup();
    await open(panel);
    const hostile = ['"'.repeat(19_000), ",".repeat(19_000), "a\n" + '""'.repeat(3_000), "a\n".repeat(3_000)];
    const run = () => {
      for (const text of hostile) typeCsv(text);
      typeCsv(csv);
    };
    run(); // warm-up
    expect(timeFastest(run).ms).toBeLessThan(timeBudgetMs());
    expect(errorLine().hidden).toBe(true);
  });

  it("redraws a wide table and a long narrow one, each under the live limit, within the time budget", async () => {
    const { panel } = await setup();
    await open(panel);
    // 400 columns: happy-dom reads a select's options again for each one added, so 1,000 measures its DOM, not the panel.
    const wide = [["Name", ...Array.from({ length: 399 }, (_, i) => `m${i}`)].join(","), ...Array.from({ length: 6 }, (_, r) => [`r${r}`, ...Array.from({ length: 399 }, () => "1")].join(","))].join("\n");
    const narrow = ["n,v", ...Array.from({ length: 2_500 }, (_, i) => `${i},${(i * 7) % 101}`)].join("\n");
    for (const text of [wide, narrow]) {
      expect(text.length).toBeLessThanOrEqual(20_000);
      typeCsv(text); // warm-up
      expect(errorLine().hidden).toBe(true);
      expect(timeFastest(() => typeCsv(text)).ms).toBeLessThan(timeBudgetMs());
      expect(errorLine().hidden).toBe(true);
    }
  });

  it("checks large data after a short pause, with Apply off meanwhile, and refuses data over the cap", async () => {
    const { panel } = await setup();
    await open(panel);
    typeCsv("a,b\n" + "1,2\n".repeat(7_000));
    expect(applyButton().disabled).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(applyButton().disabled).toBe(false);
    typeCsv("x".repeat(MAX_INLINE_CSV_LENGTH + 1));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(errorLine().hidden).toBe(false);
    expect(applyButton().disabled).toBe(true);
    // Big data gets no previews, but every type can still be chosen.
    typeCsv("a,b\n" + "1,2\n".repeat(20_000));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(content().querySelectorAll(".molat-chart-preview svg")).toHaveLength(0);
    expect(typeButton("bar").disabled).toBe(false);
  });
});

describe("specForType", () => {
  const monthly = readCsv("Month,Revenue,Costs\n2024-01,10,5\n2024-02,12,6\n2024-03,11,7");
  const current = { version: 1, type: "line", x: "Month", y: ["Revenue", "Costs"], title: "Money", colors: { Revenue: "#257de0" }, futureField: 1 };

  it("keeps the mapping when it fits, and the style and unknown fields always", () => {
    expect(specForType(monthly, current, "area")).toEqual({ ...current, type: "area" });
    for (const type of ["pie", "donut", "histogram", "scatter", "kpi", "table", "heatmap", "column", "bar", "combo"] as const) {
      const next = specForType(monthly, current, type);
      if (next === null) continue;
      expect(next.type).toBe(type);
      expect(next).toMatchObject({ title: "Money", colors: { Revenue: "#257de0" }, futureField: 1 });
      expect(() => renderChart(monthly, next), type).not.toThrow();
    }
    expect(specForType(monthly, current, "table")).not.toBeNull();
  });

  it("gives null when the data can't be shown that way", () => {
    const labels = readCsv("Name,Group\nann,a\nbob,b");
    expect(specForType(labels, { version: 1, type: "table" }, "histogram")).toBeNull();
  });
});

describe("the panel of a chart that follows a URL", () => {
  const source = { url: "https://user-data.example:8443/<b>sales</b>.csv?key=secret", refreshMinutes: 30 };
  const originLine = () => content().querySelector<HTMLElement>(".molat-chart-origin")!;

  async function openLinked() {
    const { editor, panel } = await setup();
    editor.apply({ ops: [{ type: "set_block", blockId: "c", attrs: { spec, csv, source } }], actor: user });
    await open(panel);
    return { editor, panel };
  }

  it("says which site the data comes from, and nothing for another chart", async () => {
    const { panel, editor } = await openLinked();
    expect(originLine().hidden).toBe(false);
    expect(originLine().textContent).toBe("Data from user-data.example:8443. If you change the data here, the chart stops following that address.");
    editor.apply({ ops: [{ type: "set_block", blockId: "c", attrs: { spec, csv } }], actor: user });
    await open(panel);
    expect(originLine().hidden).toBe(true);
  });

  it("keeps the source, and data that arrived meanwhile, when only the type changes", async () => {
    const { editor } = await openLinked();
    const newer = "Region,Sales,Costs\nNorth,11,5\n";
    editor.apply({ ops: [{ type: "set_block", blockId: "c", attrs: { spec, csv: newer, source } }], actor: { kind: "system", id: "sync" } });
    typeButton("bar").click();
    submit();
    expect(editor.doc.blocks[1]!.attrs).toEqual({ spec: { ...spec, type: "bar" }, csv: newer, source });
  });

  it("drops the source when new data is typed", async () => {
    const { editor } = await openLinked();
    typeCsv("Region,Sales\nWest,3\n");
    submit();
    expect(attrsOf(editor).csv).toBe("Region,Sales\nWest,3\n");
    expect(editor.doc.blocks[1]!.attrs).not.toHaveProperty("source");
  });
});
