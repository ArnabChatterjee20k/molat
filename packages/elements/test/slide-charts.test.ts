// @vitest-environment happy-dom
import { createEditor, defineBlock, type Block, type Editor } from "@molat/engine";
import { afterEach, describe, expect, test } from "vitest";
import type { MolatChart, MolatPresentation, MolatPresenter } from "../src/index.ts";
import "../src/index.ts";
import { chartBlock } from "@molat/charts";
import { cleanup, settle } from "./dom.ts";

afterEach(cleanup);

const h = (id: string, text: string): Block => ({ id, type: "heading", attrs: { level: 1 }, content: [{ text }] });
const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const row = (id: string, cells: string[], isHeader = false): Block => ({
  id,
  type: "table_row",
  attrs: { header: isHeader },
  children: cells.map((text, c) => ({ id: `${id}c${c}`, type: "table_cell", attrs: { column: `col${c}` }, children: [p(`${id}c${c}p`, text)] })),
});
const sales: Block = { id: "t", type: "table", children: [{ id: "col0", type: "table_column" }, { id: "col1", type: "table_column" }, row("head", ["Region", "Sales"], true), row("a", ["North", "10"])] };
const chart = (id: string, attrs: Record<string, unknown> = {}): Block => ({ id, type: "chart", attrs: { spec: { version: 1, type: "column", x: "Region", y: ["Sales"] }, csv: "Region,Sales\nStale,1\n", ...attrs } as Block["attrs"] });
const badge = defineBlock({ type: "badge", spec: { kind: "atom", attrs: { label: { default: "", validate: (value) => typeof value === "string" } } }, element: "test-badge" });
const blocks: Block[] = [h("one", "Data"), sales, h("two", "Chart"), chart("c", { source: { tableId: "t" } }), h("three", "Badge"), { id: "b", type: "badge", attrs: { label: "New" } }];

async function mount<T extends HTMLElement>(tag: string): Promise<{ element: T; editor: Editor }> {
  const editor = createEditor({ blocks: [chartBlock, badge], doc: { blocks } });
  document.body.innerHTML = `<${tag}></${tag}>`;
  const element = document.body.firstElementChild as T & { controller: Editor };
  element.controller = editor;
  await settle();
  return { element, editor };
}
// ui-sdk may move open dialog content out of the element, so parts are looked up in the page.
const chartIn = (selector: string) => document.querySelector<MolatChart>(`${selector} molat-chart`);
const dataOf = (element: MolatChart | null) => element?.shadowRoot!.querySelector(".data")!.textContent;

describe("charts on slides (#864)", () => {
  test("the deck draws a chart, with its table's data as it is now, in the slide's theme", async () => {
    const { element, editor } = await mount<MolatPresentation>("molat-presentation");
    element.open("two");
    await settle();
    expect(chartIn(".molat-slide-body")?.shadowRoot!.querySelector("svg")).not.toBeNull();
    expect(dataOf(chartIn(".molat-slide-body"))).toContain("North");
    expect(dataOf(chartIn(".molat-slide-body"))).not.toContain("Stale");
    expect(chartIn(".molat-slide-body")!.getAttribute("theme")).toBe("light");
    element.setAttribute("theme", "dark");
    expect(chartIn(".molat-slide-body")!.getAttribute("theme")).toBe("dark");
    editor.apply({ ops: [{ type: "insert_inline", blockId: "ac0p", offset: 5, inlines: [{ text: "west" }] }], actor: { kind: "user", id: "ana" } });
    expect(dataOf(chartIn(".molat-slide-body"))).toContain("Northwest");
  });

  test("the presenter view draws the chart as the next slide and as the current one", async () => {
    const { element } = await mount<MolatPresenter>("molat-presenter");
    expect(dataOf(chartIn(".molat-presenter-next-slide"))).toContain("North");
    element.goTo("two");
    expect(dataOf(chartIn(".molat-presenter-current-slide"))).toContain("North");
  });

  test.each(["molat-presentation", "molat-presenter"])("<%s> draws the app's own blocks given as customBlocks", async (tag) => {
    const { element } = await mount<MolatPresentation | MolatPresenter>(tag);
    if ("open" in element) element.open();
    element.goTo("three");
    expect(document.querySelector("test-badge")).toBeNull();
    element.customBlocks = [badge];
    expect((document.querySelector("test-badge") as unknown as { attrs: unknown }).attrs).toEqual({ label: "New" });
    element.goTo("two");
    expect(chartIn(".molat-slide-body")).not.toBeNull();
  });

  test("a click on a chart leaves the keys with the deck", async () => {
    const { element } = await mount<MolatPresentation>("molat-presentation");
    element.open("two");
    await settle();
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    chartIn(".molat-slide-body")!.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
  });
});
