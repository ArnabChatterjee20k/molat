// @vitest-environment happy-dom
// To-do boxes in the view: a click or the shortcut ticks the item; read-only, and outside the editor, they are disabled.
import { findBlock, type Block, type Doc, type EditorController } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { mountView, renderReadOnly, type EditorView, type ViewOptions } from "../src/index.ts";
import { createTestEditor } from "./editor.ts";

const item = (id: string, checked?: boolean): Block => ({ id, type: "task_item", ...(checked === undefined ? {} : { attrs: { checked } }), children: [{ id: `${id}-text`, type: "paragraph", content: [{ text: id }] }] });
const doc: Doc = { blocks: [{ id: "list", type: "task_list", children: [item("a"), item("b", true)] }] };

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

function mount(options: ViewOptions = {}) {
  const el = document.createElement("div");
  document.body.append(el);
  const editor = createTestEditor(doc);
  view = mountView(el, editor, { input: "contenteditable", ...options });
  editor.view = view;
  const box = (id: string) => el.querySelector<HTMLInputElement>(`[data-block-id="${id}"] > input`)!;
  const isTicked = (id: string) => findBlock(editor.doc, id)!.attrs?.checked === true;
  return { el, editor, view, box, isTicked };
}

describe("to-do boxes", () => {
  it("tick their item with a click, in the same element, and undo unticks it", () => {
    const { editor, box, isTicked } = mount();
    const first = box("a");
    first.click();
    expect([isTicked("a"), first.checked, first.parentElement!.dataset.checked]).toEqual([true, true, "true"]);
    expect(box("a")).toBe(first);
    editor.run("undo");
    expect([isTicked("a"), first.checked]).toEqual([false, false]);
    box("b").click();
    expect([isTicked("b"), box("b").checked]).toEqual([false, false]);
  });

  it("leave focus and caret where they are: a press does nothing, and the page hears no input", () => {
    const { el, editor, box } = mount();
    const heard: string[] = [];
    for (const type of ["input", "change"]) el.addEventListener(type, () => heard.push(type));
    const before = editor.selection;
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    box("b").dispatchEvent(press);
    box("b").click();
    expect(press.defaultPrevented).toBe(true);
    expect(box("b").tabIndex).toBe(-1);
    expect(editor.selection).toEqual(before);
    expect(heard).toEqual([]);
  });

  it("show what the document says when the change is refused", () => {
    const { editor, box, isTicked } = mount();
    (editor as { run: EditorController["run"] }).run = () => ({ ok: false, error: { code: "refused", message: "" } });
    box("a").click();
    expect([isTicked("a"), box("a").checked]).toEqual([false, false]);
  });

  it("can't be changed while read-only, and can again afterwards", () => {
    const { view, box } = mount({ readOnly: true });
    expect([box("a").disabled, box("b").disabled]).toEqual([true, true]);
    view.setReadOnly(false);
    expect([box("a").disabled, box("b").disabled]).toEqual([false, false]);
    view.setReadOnly(true);
    expect(box("a").disabled).toBe(true);
  });

  it("are drawn by renderReadOnly disabled", () => {
    const container = document.createElement("div");
    renderReadOnly(container).update(doc.blocks);
    expect([...container.querySelectorAll("input")].map((box) => [box.disabled, box.checked])).toEqual([[true, false], [true, true]]);
  });

  it.each([false, true])("Mod+Enter ticks the caret's item (read-only: %s)", (readOnly) => {
    const { el, view, isTicked } = mount();
    view.focus();
    view.setReadOnly(readOnly);
    const press = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(press);
    expect([isTicked("a"), press.defaultPrevented]).toEqual([!readOnly, !readOnly]);
  });

  it("Mod+Enter and a click change nothing, and say why, when someone else already suggested a tick", () => {
    const refused: string[] = [];
    const { el, editor, view, box, isTicked } = mount({ onEditRefused: ({ command, error }) => refused.push(`${command} ${error.code}`) });
    const suggestion = { kind: "set", suggestion: "s1", author: { kind: "user", id: "someone-else" }, previous: { blockType: "task_item" } } as const;
    editor.apply({ ops: [{ type: "set_block", blockId: "a", attrs: { checked: true }, suggestion }], actor: { kind: "user", id: "someone-else" } });
    editor.run("setSuggesting", { on: true });
    view.focus();
    const before = editor.doc;
    const press = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(press);
    box("a").click();
    expect(editor.doc).toEqual(before);
    expect([press.defaultPrevented, isTicked("a"), box("a").checked]).toEqual([true, true, true]);
    expect(refused).toEqual(["toggleChecked suggestion_unsupported", "toggleChecked suggestion_unsupported"]);
  });

  it("Mod+Enter outside a to-do list is left to the browser", () => {
    const { el, editor, view } = mount({ onEditRefused: () => expect.unreachable() });
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "text", type: "paragraph", content: [{ text: "x" }] } }], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId: "text", offset: 0 }, head: { blockId: "text", offset: 0 } } });
    view.focus();
    const press = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
  });
});
