// @vitest-environment happy-dom
// A toggle on screen: its button hides what is under the title for this view only, and the caret never is where nothing shows.
import type { Block, Doc, Operation, Selection } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { mountView, renderReadOnly, type EditorView, type ViewOptions } from "../src/index.ts";
import { createTestEditor } from "./editor.ts";

const p = (id: string, text = id): Block => ({ id, type: "paragraph", content: [{ text }] });
const toggle = (id: string, ...children: Block[]): Block => ({ id, type: "toggle", children });
const caret = (blockId: string, offset = 0): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });
const start: Doc = { blocks: [p("before"), toggle("t", p("title"), p("body"), toggle("in", p("in-title"), p("in-body"))), p("after")] };

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function mount(options: ViewOptions = {}, doc: Doc = start) {
  const el = document.createElement("div");
  document.body.append(el);
  const editor = createTestEditor(doc);
  view = mountView(el, editor, { input: "contenteditable", ...options });
  editor.view = view;
  const box = (id: string) => el.querySelector<HTMLElement>(`[data-block-id="${id}"]`)!;
  const button = (id: string) => box(id).querySelector<HTMLButtonElement>(":scope > button")!;
  return {
    el,
    editor,
    button,
    isOpen: (id: string) => {
      expect(button(id).getAttribute("aria-expanded")).toBe(box(id).dataset.toggleOpen);
      return box(id).dataset.toggleOpen === "true";
    },
    select: (selection: Selection) => editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: selection }),
    press: (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    },
  };
}

describe("a toggle", () => {
  it("starts closed, and its button opens it without changing the document", () => {
    const { editor, button, isOpen } = mount();
    const before = editor.doc;
    expect([isOpen("t"), isOpen("in")]).toEqual([false, false]);
    button("t").click();
    expect([isOpen("t"), isOpen("in")]).toEqual([true, false]);
    button("t").click();
    expect(isOpen("t")).toBe(false);
    expect(editor.doc).toBe(before);
  });

  it("opens when the caret goes to what it hides, also two levels in", () => {
    const { select, isOpen } = mount();
    select(caret("title", 2));
    expect(isOpen("t")).toBe(false);
    select(caret("in-title"));
    expect([isOpen("t"), isOpen("in")]).toEqual([true, false]);
    select(caret("in-body"));
    expect(isOpen("in")).toBe(true);
  });

  it("stays closed when a selection only runs over it", () => {
    const { select, isOpen } = mount();
    select({ kind: "text", anchor: { blockId: "before", offset: 0 }, head: { blockId: "in-body", offset: 1 } });
    expect([isOpen("t"), isOpen("in")]).toEqual([false, false]);
  });

  it("is marked when a selection takes all it hides", () => {
    const { el, select } = mount({}, { blocks: [p("before"), toggle("t", p("title"), p("body")), toggle("u", p("title-u"), p("body-u")), p("after")] });
    const marked = () => [...el.querySelectorAll<HTMLElement>(".molat-selected")].map((block) => block.dataset.blockId);
    const from = (anchor: string, head: string, offset = 0): Selection => ({ kind: "text", anchor: { blockId: anchor, offset }, head: { blockId: head, offset: 1 } });
    select(from("title", "after"));
    expect(marked()).toEqual(["t", "u"]);
    select(from("after", "title-u"));
    expect(marked()).toEqual(["u"]);
    select(from("before", "title"));
    expect(marked()).toEqual([]);
    select(from("title", "after"));
    select(caret("after"));
    expect(marked()).toEqual([]);
  });

  it("closing it takes a caret inside to the end of the title", () => {
    const { editor, button, select } = mount();
    select(caret("in-body", 3));
    button("t").click();
    expect(editor.selection).toEqual(caret("title", 5));
  });

  it("Mod+Enter opens and closes the caret's toggle, and still ticks a to-do item in it", () => {
    const todo: Block = { id: "l", type: "task_list", children: [{ id: "i", type: "task_item", children: [p("todo")] }] };
    const { editor, press, select, isOpen } = mount({}, { blocks: [toggle("t", p("title"), p("body"), todo), p("after")] });
    select(caret("title", 5));
    expect(press("Enter", { ctrlKey: true })).toBe(true);
    expect(isOpen("t")).toBe(true);
    select(caret("body"));
    press("Enter", { ctrlKey: true });
    expect([isOpen("t"), editor.selection]).toEqual([false, caret("title", 5)]);
    select(caret("todo"));
    press("Enter", { ctrlKey: true });
    expect(isOpen("t")).toBe(true);
    expect(editor.doc.blocks[0]!.children![2]!.children![0]!.attrs?.checked).toBe(true);
    select(caret("after"));
    press("Enter", { ctrlKey: true });
    expect(isOpen("t")).toBe(true);
  });

  it("leaves Mod+Enter to an app that bound it", () => {
    const { press, select, isOpen } = mount({ keymap: { "Mod-Enter": { command: "splitBlock" } } });
    select(caret("title", 5));
    press("Enter", { ctrlKey: true });
    // The split puts the caret under the title, so it is open for that reason, with a new line in it.
    expect(isOpen("t")).toBe(true);
    expect(view!.dom.querySelectorAll('[data-block-id="t"] > div > p')).toHaveLength(3);
  });

  it("one this person makes is open, and one someone else adds is closed", () => {
    const { editor, isOpen, select } = mount();
    select(caret("after"));
    editor.run("toggleContainer", { type: "toggle", nests: true });
    expect(isOpen(editor.doc.blocks[2]!.id)).toBe(true);
    const op: Operation = { type: "insert_block", parentId: null, index: 0, block: toggle("theirs", p("their-title"), p("their-body")) };
    editor.apply({ ops: [op], actor: { kind: "agent", id: "other" } });
    expect(isOpen("theirs")).toBe(false);
  });

  it("while reading, its button works and can be reached with Tab", () => {
    const { editor, button, isOpen } = mount();
    expect(button("t").tabIndex).toBe(-1);
    const before = editor.doc;
    view!.setReadOnly(true);
    expect(button("t").tabIndex).toBe(0);
    button("t").click();
    expect(isOpen("t")).toBe(true);
    expect(editor.doc).toBe(before);
    view!.setReadOnly(false);
    expect(button("t").tabIndex).toBe(-1);
  });

  it("outside the editor everything shows and there is no button", () => {
    const el = document.createElement("div");
    renderReadOnly(el).update(start.blocks);
    expect(el.querySelector("button")).toBeNull();
    expect(el.querySelector("[data-toggle-open]")).toBeNull();
    expect(el.textContent).toBe("beforetitlebodyin-titlein-bodyafter");
  });
});
