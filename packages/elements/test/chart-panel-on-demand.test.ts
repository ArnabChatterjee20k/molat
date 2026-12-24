// @vitest-environment happy-dom
// With `@molat/elements/editing`, the chart panel loads when someone first asks to edit a chart.
import { chartBlock } from "@molat/charts";
import { createEditor, type Block, type Editor } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../src/editing.ts";
import { CHART_EDIT_EVENT } from "../src/chart.ts";
import type { MolatChartPanel } from "../src/chart-panel.ts";
import { cleanup, settle } from "./dom.ts";

afterEach(cleanup);

const user = { kind: "user", id: "u" } as const;
const attrs = (region: string) => ({ spec: { version: 1, type: "column", x: "Region", y: ["Sales"] }, csv: `Region,Sales\n${region},10\nSouth,20\n` });
const blocks: Block[] = [
  { id: "p", type: "paragraph", content: [{ text: "text" }] },
  { id: "c", type: "chart", attrs: attrs("North") },
  { id: "d", type: "chart", attrs: attrs("East") },
];

function addPage(): { surface: HTMLElement; panel: MolatChartPanel; editor: Editor } {
  const root = document.createElement("div");
  root.innerHTML = `<div id="surface"><button></button></div><molat-chart-panel surface="surface"></molat-chart-panel>`;
  document.body.append(root);
  const panel = root.querySelector("molat-chart-panel") as MolatChartPanel;
  const editor = createEditor({ blocks: [chartBlock], doc: { blocks }, actor: user });
  panel.controller = editor;
  return { surface: root.querySelector<HTMLElement>("button")!, panel, editor };
}

const askToEdit = (from: HTMLElement, blockId = "c") => from.dispatchEvent(new CustomEvent(CHART_EDIT_EVENT, { bubbles: true, composed: true, detail: { blockId } }));
const select = (editor: Editor, ...blockIds: string[]) => editor.apply({ ops: [], actor: user, selectionAfter: { kind: "blocks", blockIds }, addToHistory: false });
const press = (from: HTMLElement, key: string, more: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, composed: true, ...more });
  from.dispatchEvent(event);
  return event;
};
const isLoaded = () => customElements.get("molat-loaded-chart-panel") !== undefined;
const shownData = () => document.querySelector<HTMLTextAreaElement>(".molat-chart-panel-content textarea")?.value;
const opened = (panel: MolatChartPanel) => vi.waitFor(() => expect(panel.isEditing).toBe(true), { timeout: 10_000 });

describe("the chart panel on a page for editing", () => {
  it("isn't loaded for anything but a request to edit a chart", async () => {
    const { surface, panel, editor } = addPage();
    askToEdit(surface, "p");
    expect(panel.edit()).toBe(false);
    for (const selected of [["p"], ["c", "d"]]) {
      select(editor, ...selected);
      expect(press(surface, "Enter").defaultPrevented).toBe(false);
    }
    select(editor, "c");
    expect(press(surface, "Enter", { shiftKey: true }).defaultPrevented).toBe(false);
    expect(press(surface, "Enter", { isComposing: true }).defaultPrevented).toBe(false);
    expect(press(surface, "a").defaultPrevented).toBe(false);
    await new Promise((done) => setTimeout(done, 50));
    expect(isLoaded()).toBe(false);
  });

  it("takes Enter on a selected chart, and stays closed if the person went on typing while it loaded", async () => {
    const { surface, panel, editor } = addPage();
    const reached = vi.fn();
    surface.addEventListener("keydown", reached);
    select(editor, "c");
    expect(press(surface, "Enter").defaultPrevented).toBe(true);
    expect(reached).not.toHaveBeenCalled();
    press(surface, "x");
    await vi.waitFor(() => expect(isLoaded()).toBe(true), { timeout: 10_000 });
    await settle();
    expect(panel.isEditing).toBe(false);
    press(surface, "Enter");
    expect(panel.isEditing).toBe(true);
    expect(shownData()).toBe(attrs("North").csv);
  });

  it("opens the chart asked for last, with what it was given before it was loaded", async () => {
    const { surface, panel } = addPage();
    const assets = { upload: async () => ({ url: "https://files.example/a.csv" }) };
    Object.assign(panel, { assets, documentId: "doc" });
    askToEdit(surface, "c");
    document.dispatchEvent(new Event("pointerdown"));
    askToEdit(surface, "d");
    await opened(panel);
    expect(shownData()).toBe(attrs("East").csv);
    const loaded = panel.querySelector("molat-loaded-chart-panel") as MolatChartPanel;
    expect([loaded.assets, loaded.documentId, panel.assets, panel.documentId]).toEqual([assets, "doc", assets, "doc"]);
    document.querySelector<HTMLElement>(".molat-chart-panel-content [data-action=cancel]")!.click();
    await vi.waitFor(() => expect(panel.isEditing).toBe(false));
    expect(panel.edit("c")).toBe(true);
    expect(shownData()).toBe(attrs("North").csv);
  });

  it("follows another controller and surface once it is loaded", async () => {
    const { surface, panel } = addPage();
    expect(panel.edit("c")).toBe(true);
    await opened(panel);
    panel.controller = createEditor({ blocks: [chartBlock], doc: { blocks: blocks.slice(2) }, actor: user });
    await vi.waitFor(() => expect(panel.isEditing).toBe(false));
    const other = document.createElement("div");
    document.body.append(other);
    panel.surface = other;
    askToEdit(surface, "d");
    expect(panel.isEditing).toBe(false);
    askToEdit(other, "d");
    expect(panel.isEditing).toBe(true);
  });
});
