// @vitest-environment happy-dom
// What a copy, cut or drag of suggested and commented text carries: the text's own formatting only.
import { createEditor, type Actor, type Block, type Mark } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

const ada: Actor = { kind: "user", id: "Ada" };
const author = { kind: "user", id: "Ada" };
const insertion: Mark = { type: "insertion", attrs: { suggestion: "s1", author } };
const deletion: Mark = { type: "deletion", attrs: { suggestion: "s1", author } };
const comment: Mark = { type: "comment", attrs: { thread: "t1" } };
const bold: Mark = { type: "bold" };
const item = (id: string, text: string): Block => ({ id, type: "list_item", children: [{ id: `${id}-text`, type: "paragraph", content: [{ text }] }] });

const blocks: Block[] = [
  { id: "plain", type: "paragraph", content: [{ text: "nothing here" }] },
  { id: "words", type: "paragraph", content: [{ text: "We " }, { text: "think", marks: [bold, deletion] }, { text: "know", marks: [insertion] }, { text: " it, " }, { text: "maybe", marks: [comment] }, { text: "." }] },
  { id: "head", type: "heading", attrs: { level: 2 }, content: [{ text: "The plan" }], suggestion: { kind: "remove", suggestion: "s2", author: ada } },
  { id: "list", type: "bullet_list", children: [item("i1", "one"), item("i2", "two")], suggestion: { kind: "remove", suggestion: "s3", author: ada } },
  { id: "picture", type: "image", attrs: { src: "/assets/a.png", alt: "" }, suggestion: { kind: "remove", suggestion: "s4", author: ada } },
  {
    id: "table",
    type: "table",
    children: [
      { id: "c1", type: "table_column" },
      { id: "c2", type: "table_column" },
      { id: "row", type: "table_row", suggestion: { kind: "remove", suggestion: "s5", author: ada }, children: ["c1", "c2"].map((column): Block => ({ id: `cell-${column}`, type: "table_cell", attrs: { column }, children: [{ id: `text-${column}`, type: "paragraph", content: [{ text: `in ${column}` }] }] })) },
    ],
  },
  { id: "points", type: "bullet_list", children: [item("p1", "noted"), { id: "p2", type: "list_item", children: [{ id: "p2-a", type: "paragraph", content: [{ text: "first", marks: [comment] }] }, { id: "p2-b", type: "paragraph", content: [{ text: "second" }] }] }, { id: "p3", type: "list_item", children: [{ id: "p3-head", type: "heading", content: [{ text: "Head", marks: [comment] }] }] }] },
  { id: "lines", type: "code_block", content: [{ text: "a\n\nb" }] },
  { id: "notes", type: "task_list", children: [{ id: "n1", type: "task_item", attrs: { checked: true }, children: [{ id: "n1-text", type: "paragraph", content: [{ text: "noted", marks: [comment] }] }] }, { id: "n2", type: "task_item", children: [{ id: "n2-a", type: "paragraph", content: [{ text: "first", marks: [comment] }] }, { id: "n2-b", type: "paragraph", content: [{ text: "second" }] }] }, { id: "n3", type: "task_item", children: [{ id: "n3-head", type: "heading", content: [{ text: "Head", marks: [comment] }] }] }] },
  { id: "map", type: "image", attrs: { src: "/assets/map.png", alt: "A map" } },
  { id: "end", type: "paragraph", content: [{ text: "end" }] },
];

function mount(content: Block[] = blocks) {
  const editor = createEditor({ doc: { blocks: content }, actor: ada });
  const el = document.createElement("div");
  document.body.append(el);
  view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec });
  const textIn = (selector: string): Node => {
    const node = document.createTreeWalker(el.querySelector(selector)!, NodeFilter.SHOW_TEXT).nextNode();
    if (!node) throw new Error(`no text in ${selector}`);
    return node;
  };
  const select = (from: string, start: number, to: string, end: number) => document.getSelection()!.setBaseAndExtent(textIn(from), start, textIn(to), end);
  return { el, editor, textIn, select };
}

const block = (id: string) => `[data-block-id="${id}"]`;

/** Dispatches the event and returns what the view put in its data (nothing when it left that to the browser). */
function dispatch(target: Node, type: "copy" | "cut" | "dragstart") {
  const data: Record<string, string> = {};
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, type === "dragstart" ? "dataTransfer" : "clipboardData", { value: { setData: (kind: string, value: string) => (data[kind] = value) } });
  target.dispatchEvent(event);
  return { html: data["text/html"], text: data["text/plain"], isPrevented: event.defaultPrevented };
}

describe("copying text under review", () => {
  it("writes text without suggestions or comments itself too", () => {
    const { el, select } = mount();
    select(block("plain"), 0, block("plain"), 7);
    expect(dispatch(el, "copy")).toEqual({ html: "nothing", text: "nothing", isPrevented: true });
  });

  it("keeps the text and its own marks, without the suggestion and comment marks", () => {
    const { el, select } = mount();
    select(block("words"), 0, `${block("words")} [data-mark="comment"]`, 3);
    expect(dispatch(el, "copy")).toEqual({ html: 'We <strong data-mark="bold">think</strong>know it, may', text: "We thinkknow it, may", isPrevented: true });
    select(`${block("words")} del`, 1, `${block("words")} del`, 4);
    expect(dispatch(el, "copy").html).toBe('<strong data-mark="bold">hin</strong>');
  });

  it("keeps a heading or list the selection is inside, without the block's suggestion", () => {
    const { el, select } = mount();
    select(block("head"), 4, block("head"), 8);
    expect(dispatch(el, "copy").html).toMatch(/^<h2 [^>]*>plan<\/h2>$/);
    select(block("i1"), 1, block("i2"), 2);
    const { html } = dispatch(el, "copy");
    expect(html).toMatch(/^<ul [^>]*><li [^>]*><p [^>]*>ne<\/p><\/li><li [^>]*><p [^>]*>tw<\/p><\/li><\/ul>$/);
    expect(html).not.toMatch(/suggest/i);
  });

  it("leaves out the empty block that keeps the former place of a moved one, and a quote with nothing else in it (#543)", () => {
    const p = (id: string, text: string, suggestion?: Block["suggestion"]): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [], ...(suggestion ? { suggestion } : {}) });
    const from = (id: string, moved: string) => p(id, "", { kind: "remove", suggestion: "s1", author: ada, moved });
    const { el, select } = mount([
      p("a", "one"),
      from("spot1", "c"),
      { id: "q", type: "blockquote", children: [from("spot2", "c")] },
      p("b", "two"),
      p("c", "three", { kind: "move", suggestion: "s1", author: ada, from: "spot1" }),
    ]);
    select(block("a"), 0, block("c"), 5);
    const { html, text } = dispatch(el, "copy");
    expect(html).toMatch(/^<p [^>]*>one<\/p><p [^>]*>two<\/p><p [^>]*>three<\/p>$/);
    expect(text!.split(/\n+/)).toEqual(["one", "two", "three"]);
  });

  it("keeps the table around cells selected in one row", () => {
    const { el, select } = mount();
    select(block("text-c1"), 0, block("text-c2"), 5);
    const holder = document.createElement("template");
    holder.innerHTML = dispatch(el, "copy").html!;
    expect([...holder.content.querySelectorAll("table tr td")].map((cell) => cell.textContent)).toEqual(["in c1", "in c2"]);
  });

  it("copies an image's full address, so it loads where it is pasted", () => {
    const { el, select } = mount();
    select(block("i2"), 0, block("end"), 3);
    const holder = document.createElement("template");
    holder.innerHTML = dispatch(el, "copy").html!;
    expect(holder.content.querySelector("img")!.getAttribute("src")).toBe(new URL("/assets/a.png", document.baseURI).href);
  });

  it("keeps the list around all the text of one item, and only then", () => {
    const { el, select } = mount();
    select(block("p1"), 0, block("p1"), 5);
    expect(dispatch(el, "cut").html).toMatch(/^<ul [^>]*><li [^>]*><p [^>]*>noted<\/p><\/li><\/ul>$/);
    select(block("p2-a"), 0, block("p2-b"), 6);
    expect(dispatch(el, "copy").html).toMatch(/^<ul [^>]*><li [^>]*><p [^>]*>first<\/p><p [^>]*>second<\/p><\/li><\/ul>$/);
    select(block("p3"), 0, block("p3"), 4);
    expect(dispatch(el, "copy").html).toMatch(/^<ul [^>]*><li [^>]*><h1 [^>]*>Head<\/h1><\/li><\/ul>$/);
    // One of the item's two paragraphs is not all of it.
    select(block("p2-a"), 0, block("p2-a"), 5);
    expect(dispatch(el, "copy").html).toBe("first");
  });

  it("leaves the list out for the text of one task, as the browser's own copy does", () => {
    for (const type of ["copy", "cut"] as const) {
      const { el, select } = mount();
      select(block("n1"), 0, block("n1"), 5);
      expect(dispatch(el, type).html).toBe("noted");
      view!.destroy();
      document.body.replaceChildren();
    }
    const { el, select } = mount();
    select(block("n2-a"), 0, block("n2-b"), 6);
    expect(dispatch(el, "copy").html).toMatch(/^<p [^>]*>first<\/p><p [^>]*>second<\/p>$/);
    select(block("n3"), 0, block("n3"), 4);
    expect(dispatch(el, "copy").html).toMatch(/^<h1 [^>]*>Head<\/h1>$/);
    // Two tasks are a list.
    select(block("n1"), 0, block("n2-b"), 6);
    expect(dispatch(el, "copy").html).toMatch(/^<ul [^>]*data-type="task_list"/);
  });

  it("keeps the line breaks that code ends in", () => {
    const { el, select } = mount();
    select(block("lines"), 1, block("lines"), 3);
    expect(dispatch(el, "copy")).toMatchObject({ html: expect.stringMatching(/^<pre [^>]*><code[^>]*>\n\n<\/code><\/pre>$/), isPrevented: true });
    select(block("lines"), 0, block("lines"), 2);
    expect(dispatch(el, "copy").html).toMatch(/^<pre [^>]*><code[^>]*>a\n<\/code><\/pre>$/);
    select(block("lines"), 0, block("lines"), 4);
    expect(dispatch(el, "copy").html).toMatch(/^<pre [^>]*><code[^>]*>a\n\nb<\/code><\/pre>$/);
  });

  it("puts a table row's cells on one line with tabs between them, as spreadsheets read them", () => {
    const { el, select } = mount();
    select(block("text-c1"), 0, block("p1"), 5);
    expect(dispatch(el, "copy").text).toBe("in c1\tin c2\nnoted");
  });

  it("keeps the text around the editor in a selection that runs on into the page", () => {
    const { el } = mount();
    el.after(Object.assign(document.createElement("p"), { textContent: "footer" }));
    document.getSelection()!.setBaseAndExtent(el.querySelector('[data-block-id="end"]')!.firstChild!, 0, el.nextElementSibling!.firstChild!, 6);
    const { html, text } = dispatch(el, "copy");
    expect(html).toContain("footer");
    expect(text).toContain("footer");
  });

  it("puts an image's description in the plain text of a copy and a cut", () => {
    const { el, select } = mount();
    select(block("n2-a"), 0, block("end"), 3);
    expect(dispatch(el, "copy").text).toBe("first\nsecond\nHead\nA map\nend");
    select(block("n2-b"), 0, block("end"), 3);
    expect(dispatch(el, "cut").text).toBe("second\nHead\nA map\nend");
  });

  it("cuts the same way", () => {
    const { el, select } = mount();
    select(block("head"), 0, block("head"), 3);
    expect(dispatch(el, "cut").html).toMatch(/^<h2 [^>]*class="molat-top"[^>]*>The<\/h2>$/);
  });

  it("drags the same content, and leaves the drag to the browser", () => {
    const { select, textIn } = mount();
    select(`${block("words")} ins`, 0, `${block("words")} ins`, 4);
    expect(dispatch(textIn(`${block("words")} ins`), "dragstart")).toEqual({ html: "know", text: "know", isPrevented: false });
    // Dragging an image is not dragging the selected text.
    select(block("i2"), 0, block("end"), 3);
    expect(dispatch(document.querySelector("img")!, "dragstart").html).toBeUndefined();
  });
});
