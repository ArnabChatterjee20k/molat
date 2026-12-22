// @vitest-environment happy-dom
// Copying each kind of block and inline from <molat-editor> and pasting it back: it comes back as itself.
import { chartBlock } from "@molat/charts";
import { embedAttrsFor, embedBlock } from "@molat/embeds";
import { createEditor, defineBlock, type Attrs, type Block, type BlockId, type Editor, type Inline } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { anchoredTable } from "../../engine/test/table-doc.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { MolatEditor } from "../src/editor.ts";

afterEach(() => document.body.replaceChildren());

const pollBlock = defineBlock({
  type: "poll",
  spec: { kind: "atom", attrs: { question: { validate: (value) => typeof value === "string" }, options: { default: [], validate: Array.isArray } } },
  element: "test-poll",
});
const customBlocks = [embedBlock, chartBlock, pollBlock];

const p = (id: string, ...content: Inline[]): Block => ({ id, type: "paragraph", content });
const line = (id: string): Block => p(id, { text: id });
const cell = (id: string, column: string, spans: Attrs = {}): Block => ({ id, type: "table_cell", attrs: { column, ...spans }, children: [line(`${id}-text`)] });
const list = (type: string, itemType: string, attrs: Attrs[]): Block => ({ id: "x", type, children: attrs.map((attr, i) => ({ id: `x${i}`, type: itemType, attrs: attr, children: [line(`x${i}-text`)] })) });
const sample = createEditor({ doc: { blocks: [line("a")] }, blocks: customBlocks });
sample.run("insertChart", { sample: true });
const chartAttrs = sample.doc.blocks.find((block) => block.type === "chart")!.attrs!;

const cases: Record<string, Block> = {
  heading: { id: "x", type: "heading", attrs: { level: 3 }, content: [{ text: "Title" }] },
  blockquote: { id: "x", type: "blockquote", children: [line("q")] },
  "bullet list": list("bullet_list", "list_item", [{}, {}]),
  "ordered list": { ...list("ordered_list", "list_item", [{}, {}]), attrs: { start: 4 } },
  "task list": list("task_list", "task_item", [{ checked: true }, { checked: false }]),
  "code block": { id: "x", type: "code_block", attrs: { language: "ts" }, content: [{ text: "\nif (a)\n  b();" }] },
  "horizontal rule": { id: "x", type: "horizontal_rule" },
  image: { id: "x", type: "image", attrs: { src: "https://example.com/a.png", alt: "A map", width: 40, height: 30 } },
  table: {
    id: "x",
    type: "table",
    children: [
      { id: "caption", type: "table_caption", content: [{ text: "Sizes" }] },
      { id: "c1", type: "table_column", attrs: { width: 120, header: true } },
      { id: "c2", type: "table_column", attrs: { align: "right" } },
      { id: "r1", type: "table_row", attrs: { header: true }, children: [cell("n", "c1"), cell("m", "c2")] },
      { id: "r2", type: "table_row", children: [cell("o", "c1", { rowspan: 2 }), cell("k", "c2")] },
      { id: "r3", type: "table_row", children: [cell("j", "c2")] },
    ],
  },
  embed: { id: "x", type: "embed", attrs: embedAttrsFor("https://www.youtube.com/watch?v=dQw4w9WgXcQ")! },
  chart: { id: "x", type: "chart", attrs: chartAttrs },
  "custom block": { id: "x", type: "poll", attrs: { question: "Tea & \"cake\"?", options: ["yes", "no"] } },
  marks: p("x", { text: "b", marks: [{ type: "bold" }, { type: "italic" }] }, { text: "u", marks: [{ type: "strike" }, { type: "underline" }] }, { text: "c", marks: [{ type: "code" }] }, { text: "2", marks: [{ type: "subscript" }] }, { text: "3", marks: [{ type: "superscript" }] }, { text: "h", marks: [{ type: "highlight", attrs: { color: "#ffee00" } }] }),
  link: p("x", { text: "see " }, { text: "it", marks: [{ type: "link", attrs: { href: "https://example.com/?a=1&b=2", title: "Two" } }] }),
  mention: p("x", { text: "ask " }, { type: "mention", attrs: { id: "u1", label: "Ana" } }, { text: " now" }),
  "line break": p("x", { text: "one" }, { type: "hard_break" }, { text: "two" }),
};

function mount(blocks: Block[], caret: BlockId): { element: MolatEditor; controller: Editor } {
  const at = { blockId: caret, offset: 0 };
  const controller = createEditor({ doc: { blocks }, blocks: customBlocks, selection: { kind: "text", anchor: at, head: at } });
  const element = document.createElement("molat-editor") as MolatEditor;
  element.viewOptions = { customBlocks };
  element.controller = controller;
  document.body.append(element);
  return { element, controller };
}

/** What a copy of everything in the editor puts on the clipboard, by the view or else as the browser does. */
function copyAll(element: MolatEditor): Record<string, string> {
  const surface = element.querySelector(".molat-editor-surface")!;
  document.getSelection()!.selectAllChildren(surface);
  const data: Record<string, string> = {};
  const event = new Event("copy", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { setData: (type: string, value: string) => (data[type] = value) } });
  surface.dispatchEvent(event);
  return event.defaultPrevented ? data : { "text/html": surface.innerHTML, "text/plain": "plain text" };
}

function paste(element: MolatEditor, data: Record<string, string>): void {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => data[type] ?? "" } });
  element.querySelector(".molat-editor-surface")!.dispatchEvent(event);
}

/** A block as it reads: without ids, with columns named by their place, and without attrs at their default. */
function shape(block: Block, columns: readonly BlockId[] = []): unknown {
  const inner = block.type === "table" ? block.children!.filter((child) => child.type === "table_column").map((child) => child.id) : columns;
  const attrs = Object.entries(block.attrs ?? {}).flatMap(([name, value]) => (value === false || value === null || value === 1 ? [] : [[name, name === "column" ? inner.indexOf(value as string) : value]]));
  return { type: block.type, attrs: Object.fromEntries(attrs), content: block.content, children: block.children?.map((child) => shape(child, inner)) };
}

describe("copying from the editor and pasting back", () => {
  for (const [name, block] of Object.entries(cases)) {
    it(`keeps a ${name}`, () => {
      const from = mount([line("before"), block, line("after")], "before");
      const data = copyAll(from.element);
      from.element.remove();
      const { element, controller } = mount([p("empty")], "empty");
      paste(element, data);
      expect(controller.doc.blocks.map((pasted) => shape(pasted))).toEqual([line("before"), block, line("after")].map((copied) => shape(copied)));
    });
  }

  it("keeps the rest when one block can't be read or its address isn't safe", () => {
    const { element, controller } = mount([p("empty")], "empty");
    const refused = `<figure data-block-id="i" data-type="image"><img src="javascript:alert(1)"></figure><molat-embed data-block-id="e" data-type="embed"></molat-embed><test-poll data-block-id="t" data-type="poll" data-attrs='{"question":5}'></test-poll>`;
    paste(element, { "text/html": `<h2 data-block-id="h" data-type="heading">Title</h2>${refused}<blockquote data-block-id="q" data-type="blockquote">${refused}</blockquote><p data-block-id="p">to <a data-mark="link" href="java&#115;cript:alert(1)">there</a>, <span data-atom="mention">@ana</span></p>`, "text/plain": "plain" });
    expect(controller.doc.blocks.map((pasted) => shape(pasted))).toEqual([
      { type: "heading", attrs: { level: 2 }, content: [{ text: "Title" }], children: undefined },
      { type: "blockquote", attrs: {}, content: undefined, children: [{ type: "paragraph", attrs: {}, content: [], children: undefined }] },
      { type: "paragraph", attrs: {}, content: [{ text: "to there, @ana" }], children: undefined },
    ]);
  });

  it("pastes a table inside a table cell as what its cells hold, with the blocks around it as themselves", () => {
    const from = mount([line("start"), cases.heading!, anchoredTable([["a", "b"]], "t"), { ...cases["bullet list"]!, id: "l" }], "start");
    const data = copyAll(from.element);
    from.element.remove();
    const table = anchoredTable([["y", "z"]], "t");
    const cell = table.children!.find((row) => row.type === "table_row")!.children![0]!;
    const { element, controller } = mount([table], cell.children![0]!.id);
    paste(element, data);
    const pasted = controller.doc.blocks[0]!.children!.find((row) => row.type === "table_row")!.children![0]!;
    expect(pasted.children!.map((block) => block.type)).toEqual(["paragraph", "heading", "paragraph", "paragraph", "bullet_list", "paragraph"]);
  });

  it("pastes very many blocks refused where the caret is within the time budget, keeping their text", () => {
    const html = "<h2>h</h2><table><tr><td>a</td></tr></table>".repeat(300);
    const target = () => {
      const table = anchoredTable([["y"]], "t");
      return mount([table], "py");
    };
    paste(target().element, { "text/html": html, "text/plain": "plain" });
    const { element, controller } = target();
    const start = performance.now();
    paste(element, { "text/html": html, "text/plain": "plain" });
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
    const cell = controller.doc.blocks[0]!.children!.at(-1)!.children![0]!;
    expect(cell.children!.filter((block) => block.content?.length)).toHaveLength(600);
  });
});
