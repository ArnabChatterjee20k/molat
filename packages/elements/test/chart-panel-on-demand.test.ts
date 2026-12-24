// @vitest-environment happy-dom
// With `@molat/elements/editing`, the chart panel loads when someone first asks to edit a chart.
import { chartBlock } from "@molat/charts";
import { createEditor } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../src/editing.ts";
import { CHART_EDIT_EVENT } from "../src/chart.ts";
import type { MolatChartPanel } from "../src/chart-panel.ts";
import { cleanup } from "./dom.ts";

afterEach(cleanup);

const attrs = { spec: { version: 1, type: "column", x: "Region", y: ["Sales"] }, csv: "Region,Sales\nNorth,10\nSouth,20\n" };

function addPage(panels: number): { surface: HTMLElement; panels: (MolatChartPanel & HTMLElement)[] } {
  const root = document.createElement("div");
  root.innerHTML = `<div id="surface"><button></button></div>` + `<molat-chart-panel surface="surface"></molat-chart-panel>`.repeat(panels);
  document.body.append(root);
  return { surface: root.querySelector<HTMLElement>("button")!, panels: [...root.querySelectorAll<MolatChartPanel & HTMLElement>("molat-chart-panel")] };
}

const askToEdit = (from: HTMLElement) => from.dispatchEvent(new CustomEvent(CHART_EDIT_EVENT, { bubbles: true, composed: true, detail: { blockId: "c" } }));
const isLoaded = () => customElements.get("molat-chart-panel") !== undefined;

describe("the chart panel on a page for editing", () => {
  it("isn't loaded before someone edits a chart, or for a page that has none", async () => {
    expect(isLoaded()).toBe(false);
    askToEdit(addPage(0).surface);
    await new Promise((done) => setTimeout(done, 50));
    expect(isLoaded()).toBe(false);
  });

  it("opens on the first Edit chart, with the controller it was given before it was loaded, and on the next", async () => {
    const { surface, panels: [panel] } = addPage(1);
    const assets = { upload: async () => ({ url: "https://files.example/a.csv" }) };
    Object.assign(panel!, { controller: createEditor({ blocks: [chartBlock], doc: { blocks: [{ id: "c", type: "chart", attrs }] }, actor: { kind: "user", id: "u" } }), assets });
    askToEdit(surface);
    // A second press while it loads opens it once.
    askToEdit(surface);
    await vi.waitFor(() => expect(panel!.isEditing).toBe(true), { timeout: 10_000 });
    expect(panel!.assets).toBe(assets);
    expect(document.querySelector<HTMLTextAreaElement>(".molat-chart-panel-content textarea")!.value).toBe(attrs.csv);
    document.querySelector<HTMLElement>(".molat-chart-panel-content [data-action=cancel]")!.click();
    await vi.waitFor(() => expect(panel!.isEditing).toBe(false));
    askToEdit(surface);
    expect(panel!.isEditing).toBe(true);
  });
});
