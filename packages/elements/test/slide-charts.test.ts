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

  test.each(["molat-presentation", "molat-presenter"])("a chart in <%s> has no Edit chart button, and Enter on it asks for no edit", async (tag) => {
    const { element } = await mount<MolatPresentation | MolatPresenter>(tag);
    if ("open" in element) element.open("two");
    else element.goTo("two");
    await settle();
    const shown = chartIn(tag === "molat-presenter" ? ".molat-presenter-current-slide" : ".molat-slide-body")!;
    let edits = 0;
    const count = () => edits++;
    document.addEventListener("molat-chart-edit", count);
    expect(shown.hasAttribute("data-editable")).toBe(false);
    shown.shadowRoot!.querySelector(".stage")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true }));
    document.removeEventListener("molat-chart-edit", count);
    expect(edits).toBe(0);
  });

  test("a control in an app's own block keeps its clicks and keys, also in a shadow root", async () => {
    const { element } = await mount<MolatPresentation>("molat-presentation");
    element.customBlocks = [badge];
    element.open("three");
    await settle();
    const host = document.querySelector(".molat-slide-body test-badge")!;
    const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    root.innerHTML = "<button>Load</button><input /><p>Text</p>";
    const click = (target: Element) => {
      for (const type of ["pointerdown", "pointerup"]) target.dispatchEvent(new PointerEvent(type, { button: 0, clientX: 5, clientY: 5, bubbles: true, composed: true }));
    };
    const press = (target: Element, key: string) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, composed: true, cancelable: true });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const at = element.index;
    click(root.querySelector("button")!);
    expect(element.index).toBe(at);
    expect(press(root.querySelector("button")!, "Enter")).toBe(false);
    for (const key of ["1", " ", "ArrowLeft", "o"]) expect(press(root.querySelector("input")!, key), key).toBe(false);
    expect(element.index).toBe(at);
    // Elsewhere on the block, keys are the deck's as before.
    expect(press(root.querySelector("p")!, "ArrowLeft")).toBe(true);
    expect(element.index).toBe(at - 1);
  });
});
