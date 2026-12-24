// @vitest-environment happy-dom
// Copying each kind of block and inline from <molat-editor> and pasting it back: it comes back as itself.
import { chartBlock } from "@molat/charts";
import { embedAttrsFor, embedBlock } from "@molat/embeds";
import { createEditor, createSchema, defaultSchemaSpec, defineBlock, isTextRun, type Attrs, type Block, type BlockId, type Editor, type Inline } from "@molat/engine";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { anchoredTable } from "../../engine/test/table-doc.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { BLOCKS_TYPE } from "../../view/src/copied-blocks.ts";
import { MolatEditor } from "../src/editor.ts";
import { loadPasteReader } from "../src/paste-reader.ts";

// As once the caret has been in an editor; paste-reader.test.ts pastes before that.
beforeAll(async () => void (await loadPasteReader()));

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

/** What a copy or cut of the DOM selection puts on the clipboard, or nothing when the view leaves it to the browser. */
function dispatchCopy(element: MolatEditor, type: "copy" | "cut"): Record<string, string> | null {
  const data: Record<string, string> = {};
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { setData: (type: string, value: string) => (data[type] = value) } });
  element.querySelector(".molat-editor-surface")!.dispatchEvent(event);
  return event.defaultPrevented ? data : null;
}

/** What a copy of everything in the editor puts on the clipboard, by the view or else as the browser does. */
function copyAll(element: MolatEditor): Record<string, string> {
  const surface = element.querySelector(".molat-editor-surface")!;
  document.getSelection()!.selectAllChildren(surface);
  return dispatchCopy(element, "copy") ?? { "text/html": surface.innerHTML, "text/plain": "plain text" };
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
  for (const [name, block] of Object.entries(cases)) for (const form of ["the blocks", "HTML alone"]) {
    it(`keeps a ${name}, with ${form} on the clipboard`, () => {
      const from = mount([line("before"), block, line("after")], "before");
      const data = copyAll(from.element);
      if (form === "HTML alone") delete data[BLOCKS_TYPE];
      from.element.remove();
      const { element, controller } = mount([p("empty")], "empty");
      paste(element, data);
      expect(controller.doc.blocks.map((pasted) => shape(pasted))).toEqual([line("before"), block, line("after")].map((copied) => shape(copied)));
    });
  }

  it("keeps what HTML can't say: a block of a type neither editor knows, with its extra fields and children, and a block's own", () => {
    const newer: Block = { id: "n", type: "callout_v9", attrs: { tone: { deep: [1] } }, extra: { by: "v9" }, children: [p("in", { text: "x", marks: [{ type: "glow" }] })] };
    const pinned: Block = { ...line("pinned"), extra: { pinned: true } };
    const from = mount([pinned, newer, line("end")], "end");
    const data = copyAll(from.element);
    from.element.remove();
    const { element, controller } = mount([p("empty")], "empty");
    paste(element, data);
    const withoutIds = ({ id: _, children, ...block }: Block): unknown => ({ ...block, ...(children ? { children: children.map(withoutIds) } : {}) });
    expect(controller.doc.blocks.map(withoutIds)).toEqual([pinned, newer, line("end")].map(withoutIds));
    controller.run("undo");
    expect(controller.doc.blocks).toEqual([p("empty")]);
  });

  it("pastes a whole code block on an empty line as code, and into code as its text", () => {
    const code = cases["code block"]!;
    const from = mount([code], "x");
    const data = copyAll(from.element);
    from.element.remove();
    const line = mount([p("empty")], "empty");
    paste(line.element, data);
    expect(line.controller.doc.blocks.map((pasted) => shape(pasted))).toEqual([shape(code)]);
    line.element.remove();
    const inCode = mount([{ ...code, content: [] }], "x");
    paste(inCode.element, data);
    expect(inCode.controller.doc.blocks.map((pasted) => shape(pasted))).toEqual([shape(code)]);
  });

  it("gives an editor made without headings and bold the text, and no block it can't display", () => {
    const from = mount([cases.heading!, line("b")], "b");
    const data = copyAll(from.element);
    from.element.remove();
    const { heading: _h, ...blocks } = defaultSchemaSpec.blocks;
    const spec = { ...defaultSchemaSpec, blocks: Object.fromEntries(Object.entries(blocks).map(([type, block]) => [type, "children" in block && block.children ? { ...block, children: block.children.filter((child) => child !== "heading") } : block])), topLevel: defaultSchemaSpec.topLevel.filter((type) => type !== "heading") };
    const at = { blockId: "empty", offset: 0 };
    const controller = createEditor({ doc: { blocks: [p("empty")] }, schema: createSchema(spec), selection: { kind: "text", anchor: at, head: at } });
    const element = document.createElement("molat-editor") as MolatEditor;
    element.viewOptions = { schema: spec };
    element.controller = controller;
    document.body.append(element);
    paste(element, data);
    expect(controller.doc.blocks.map(({ type, content }) => ({ type, content }))).toEqual([{ type: "paragraph", content: [{ text: "Title" }] }, { type: "paragraph", content: [{ text: "b" }] }]);
  });

  /** Cuts from one block's text to another's, and pastes that into an empty document. */
  function cutAndPaste(block: Block, from: readonly [BlockId, number], to: readonly [BlockId, number]): unknown[] {
    const source = mount([line("before"), block], "before");
    const textIn = (id: BlockId) => document.createTreeWalker(source.element.querySelector(`[data-block-id="${id}"]`)!, NodeFilter.SHOW_TEXT).nextNode()!;
    document.getSelection()!.setBaseAndExtent(textIn(from[0]), from[1], textIn(to[0]), to[1]);
    const data = dispatchCopy(source.element, "cut")!;
    source.element.remove();
    const { element, controller } = mount([p("empty")], "empty");
    paste(element, data);
    return controller.doc.blocks.map((pasted) => shape(pasted));
  }

  it("keeps a list, its checks and a table when some of their items or rows are cut", () => {
    const tasks = cases["task list"]!;
    expect(cutAndPaste(tasks, ["x0-text", 0], ["x1-text", 7])).toEqual([shape(tasks)]);
    const table = anchoredTable([["a", "b"], ["c", "d"], ["e", "f"]], "t");
    const [cut] = cutAndPaste(table, ["pa", 0], ["pd", 1]) as { type: string; children: { type: string }[] }[];
    expect(cut!.children.map((child) => child.type)).toEqual(["table_column", "table_column", "table_row", "table_row"]);
  });

  it("keeps the spaces and line breaks at the ends of cut text", () => {
    const code: Block = { id: "x", type: "code_block", content: [{ text: "a\n  b\nc" }] };
    expect(cutAndPaste(code, ["x", 1], ["x", 6])).toEqual([shape(p("x", { type: "hard_break" }, { text: "  b" }, { type: "hard_break" }))]);
    expect(cutAndPaste(p("x", { text: "the  brown fox" }), ["x", 3], ["x", 11])).toEqual([shape(p("x", { text: "  brown " }))]);
  });

  it("keeps text in elements from elsewhere that are named like blocks", () => {
    const { element, controller } = mount([p("empty")], "empty");
    const html = `<figure data-type="image"><img src="https://example.com/a.png"><figcaption>Cap</figcaption></figure><div data-type="image"><p>no image</p></div><div data-type="embed"><p>no address</p></div><div data-type="poll" data-attrs='{"question":"Q"}'>with it</div><div data-block-id="u" data-type="unheard" data-rendition=""><p>shown</p></div><p>by <span data-atom="unheard">@ana</span></p>`;
    paste(element, { "text/html": html, "text/plain": "plain" });
    const read = controller.doc.blocks.map((block) => (block.content ? block.content.map((inline) => (isTextRun(inline) ? inline.text : "?")).join("") : block.type));
    expect(read).toEqual(["image", "no image", "no address", "poll", "with it", "shown", "by @ana"]);
    expect(controller.doc.blocks[0]!.attrs).toEqual({ src: "https://example.com/a.png", caption: "Cap" });
  });

  it("reads custom blocks when one is listed twice", () => {
    const at = { blockId: "empty", offset: 0 };
    const controller = createEditor({ doc: { blocks: [p("empty")] }, blocks: customBlocks, selection: { kind: "text", anchor: at, head: at } });
    const element = document.createElement("molat-editor") as MolatEditor;
    element.viewOptions = { customBlocks: [...customBlocks, pollBlock] };
    element.controller = controller;
    document.body.append(element);
    paste(element, { "text/html": `<h2>T</h2><test-poll data-block-id="t" data-type="poll" data-attrs='{"question":"Q"}'></test-poll>`, "text/plain": "plain" });
    expect(controller.doc.blocks.map((block) => block.type)).toEqual(["heading", "poll", "paragraph"]);
  });

  for (const [place, isSuggesting] of [["a table cell", false], ["an empty line while suggesting", true]] as const) {
    it(`keeps every heading and list of 100 sections with 25 tables pasted into ${place}`, () => {
      const section = (i: number) => `<h2>h</h2><p>p</p><ul><li>a</li><li>b</li></ul>${i % 4 === 0 ? `<table><tr><td>${["c", "<ul><li>c</li></ul>", "<h3>c</h3>"][i % 3]}</td></tr></table>` : ""}`;
      const { element, controller } = isSuggesting ? mount([p("empty")], "empty") : mount([anchoredTable([["y"]], "t")], "py");
      if (isSuggesting) controller.run("setSuggesting", { on: true });
      paste(element, { "text/html": `<p>s</p>${Array.from({ length: 100 }, (_, i) => section(i)).join("")}`, "text/plain": "plain" });
      const blocks = isSuggesting ? controller.doc.blocks : controller.doc.blocks[0]!.children!.at(-1)!.children![0]!.children!;
      const count = (type: string) => blocks.filter((block) => block.type === type).length;
      // Unwrapped tables give what their cells hold: 9 lists and 8 headings.
      expect([count("heading"), count("bullet_list"), count("table")]).toEqual(isSuggesting ? [100, 100, 25] : [108, 108, 0]);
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
    const targets = [target(), target(), target()];
    let run = 0;
    const { ms } = timeFastest(() => paste(targets[run++]!.element, { "text/html": html, "text/plain": "plain" }), targets.length);
    expect(ms).toBeLessThan(timeBudgetMs());
    const { controller } = targets.at(-1)!;
    const cell = controller.doc.blocks[0]!.children!.at(-1)!.children![0]!;
    expect(cell.children!.filter((block) => block.content?.length)).toHaveLength(600);
  });
});
