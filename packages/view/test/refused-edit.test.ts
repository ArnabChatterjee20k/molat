// @vitest-environment happy-dom
// What the view passes on when the controller refuses an edit from a key, typing, a paste or a drop.
import type { Actor, Block, BlockSuggestion, Doc, Selection } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountView, type EditorView, type RefusedEdit, type ViewOptions } from "../src/index.ts";
import { createTestEditor, docText, paragraphs } from "./editor.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const writer: Actor = { kind: "agent", id: "writer" };
const at = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });
const p = (id: string, text: string, suggestion?: BlockSuggestion): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [], ...(suggestion ? { suggestion } : {}) });

/** "Moved from here" above a line, with the moved block below it. */
const movedAway: Doc = {
  blocks: [
    p("spot", "", { kind: "remove", suggestion: "s1", author: writer, moved: "moved" }),
    p("line", "below"),
    p("moved", "moved", { kind: "move", suggestion: "s1", author: writer, from: "spot" }),
  ],
};
/** A line suggested for removal. */
const goingAway: Doc = { blocks: [p("line", "old", { kind: "remove", suggestion: "s2", author: writer }), p("next", "next")] };

function mount(doc: Doc, selection: Selection, options: ViewOptions = {}) {
  const el = document.createElement("div");
  document.body.append(el);
  const controller = createTestEditor(doc, selection);
  const refused: RefusedEdit[] = [];
  view = mountView(el, controller, { input: "contenteditable", onEditRefused: (edit) => refused.push(edit), ...options });
  controller.view = view;
  view.focus();
  return { el, controller, refused, told: () => refused.map(({ command, error }) => [command, error.code]) };
}

const beforeInput = (el: HTMLElement, inputType: string, init: InputEventInit = {}) => el.dispatchEvent(new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true, ...init }));
const press = (el: HTMLElement, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event;
};
function paste(el: HTMLElement, data: Record<string, string>) {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => data[type] ?? "" } });
  el.dispatchEvent(event);
}

describe("onEditRefused", () => {
  it("gets the command and the controller's error when a key is refused, and the document stays", () => {
    const { el, controller, refused } = mount(movedAway, at("line", 0));
    beforeInput(el, "deleteContentBackward");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ command: "deleteBackward", error: { code: "suggestion_unsupported", details: { blockId: "spot" } } });
    expect(docText(controller.doc)).toBe("\nbelow\nmoved");
    expect(el.textContent).toBe("belowmoved");
  });

  it("gets refused typing, line breaks, shortcuts and undo", () => {
    const { el, controller, told } = mount(goingAway, at("line", 3));
    controller.run("setSuggesting", { on: true });
    beforeInput(el, "insertText", { data: "x" });
    beforeInput(el, "insertParagraph");
    press(el, "z", { ctrlKey: true, code: "KeyZ" });
    expect(told()).toEqual([["insertText", "suggestion_unsupported"], ["splitBlock", "suggestion_unsupported"], ["undo", "nothing_to_undo"]]);
  });

  it("gets a refused paste once, and a refused drop", () => {
    const { el, controller, told } = mount(goingAway, at("line", 3));
    controller.run("setSuggesting", { on: true });
    paste(el, { "text/plain": "one\ntwo" });
    expect(told()).toEqual([["insertText", "suggestion_unsupported"]]);
    const dataTransfer = { getData: (type: string) => (type === "text/plain" ? "dropped" : "") } as DataTransfer;
    const drop = new InputEvent("beforeinput", { inputType: "insertFromDrop", bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", { value: dataTransfer });
    el.dispatchEvent(drop);
    expect(told()).toHaveLength(2);
  });

  it("isn't called for pasted blocks that don't fit when their plain text goes in", () => {
    const { controller, el, told } = mount(paragraphs("ab"), at("p1", 2), { readPastedHtml: () => [{ id: "x", type: "no_such_block", content: [] }] });
    paste(el, { "text/html": "<x>c</x>", "text/plain": "c" });
    expect(docText(controller.doc)).toBe("abc");
    expect(told()).toEqual([]);
  });

  it("isn't called for a pasted table that doesn't fit when its lines go in", () => {
    const { controller, el, told } = mount(paragraphs("ab"), at("p1", 2), { readPastedText: () => [{ id: "x", type: "no_such_block", content: [] }] });
    paste(el, { "text/plain": "c\td" });
    expect(docText(controller.doc)).toBe("abc\td");
    expect(told()).toEqual([]);
  });

  it("is called for pasted blocks that don't fit when there is no plain text to paste instead", () => {
    const { controller, el, told } = mount(paragraphs("ab"), at("p1", 2), { readPastedHtml: () => [{ id: "x", type: "no_such_block" }] });
    paste(el, { "text/html": "<x></x>" });
    expect(docText(controller.doc)).toBe("ab");
    expect(told()).toEqual([["insertContent", "schema_violation"]]);
  });

  it("isn't called when the browser acts on a refused key instead, as Tab does outside a list", () => {
    const { el, told } = mount(paragraphs("ab"), at("p1", 0));
    expect(press(el, "Tab").defaultPrevented).toBe(false);
    expect(told()).toEqual([]);
  });

  it("gets a Tab in a table's last cell that can't add a row", () => {
    const cell = (id: string): Block => ({ id, type: "table_cell", children: [p(`${id}-text`, id)] });
    const table: Block = { id: "t", type: "table", children: [{ id: "c1", type: "table_column" }, { id: "r1", type: "table_row", children: [cell("a")] }] };
    const { el, controller, told } = mount({ blocks: [table] }, at("a-text", 0));
    controller.run("setSuggesting", { on: true });
    expect(press(el, "Tab").defaultPrevented).toBe(true);
    expect(told()).toEqual([["insertRowAfter", "suggestion_unsupported"]]);
  });

  it("isn't called while read-only", () => {
    const { el, told } = mount(movedAway, at("line", 0), { readOnly: true });
    beforeInput(el, "deleteContentBackward");
    press(el, "b", { ctrlKey: true, code: "KeyB" });
    expect(told()).toEqual([]);
  });

  it("reports what a listener throws, and the view goes on", () => {
    const reported: unknown[] = [];
    vi.stubGlobal("reportError", (error: unknown) => reported.push(error));
    const thrown = new Error("listener");
    const { el, controller } = mount(movedAway, at("line", 0), {
      onEditRefused: () => {
        throw thrown;
      },
    });
    beforeInput(el, "deleteContentBackward");
    expect(reported).toEqual([thrown]);
    beforeInput(el, "insertText", { data: "X" });
    expect(docText(controller.doc)).toBe("\nXbelow\nmoved");
  });
});
