// @vitest-environment happy-dom
// The view in read-only mode, in both input modes: input changes nothing, reading still works, and it can be switched while open.
import { ATTRS_CHANGE_EVENT, createEditor, defineBlock, type Doc, type Operation, type Selection } from "@molat/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mountView, type EditorView, type InputMode, type ViewOptions } from "../src/index.ts";
import { createTestEditor, docText, paragraphs, type TestEditor } from "./editor.ts";

class FakeEditContext extends EventTarget {
  text = "";
  selectionStart = 0;
  selectionEnd = 0;
  updateText(start: number, end: number, text: string): void {
    this.text = this.text.slice(0, start) + text + this.text.slice(end);
  }
  updateSelection(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  updateControlBounds(): void {}
  updateSelectionBounds(): void {}
  updateCharacterBounds(): void {}
  /** What typing (or an input method, between compositionstart and compositionend) does. */
  type(from: number, to: number, text: string): void {
    this.updateText(from, to, text);
    this.updateSelection(from + text.length, from + text.length);
    this.dispatchEvent(Object.assign(new Event("textupdate"), { updateRangeStart: from, updateRangeEnd: to, text, selectionStart: from + text.length, selectionEnd: from + text.length }));
  }
}

const win = window as unknown as { EditContext?: unknown };
let editContext: FakeEditContext | undefined;
let view: EditorView | undefined;

beforeEach(() => {
  win.EditContext = class extends FakeEditContext {
    constructor() {
      super();
      editContext = this;
    }
  };
});

afterEach(() => {
  view?.destroy();
  view = undefined;
  editContext = undefined;
  delete win.EditContext;
  document.body.replaceChildren();
});

const range = (blockId: string, from: number, to: number): Selection => ({ kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } });

function mount(input: InputMode, doc: Doc, options: ViewOptions = {}, selection?: Selection): { el: HTMLElement & { editContext?: unknown }; editor: TestEditor; view: EditorView } {
  const el = document.createElement("div");
  document.body.append(el);
  const editor = createTestEditor(doc, selection);
  view = mountView(el, editor, { input, ...options });
  editor.view = view;
  view.focus();
  return { el, editor, view };
}

const key = (name: string, init: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
const mod = (name: string, init: KeyboardEventInit = {}) => key(name, { ctrlKey: true, ...init });

function clipboard(type: string, content: Record<string, string> = {}): { event: Event; data: DataTransfer } {
  const data = new DataTransfer();
  for (const [format, value] of Object.entries(content)) data.setData(format, value);
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: data });
  return { event, data };
}

const beforeInput = (inputType: string, data: string | null = null) => new InputEvent("beforeinput", { inputType, data, bubbles: true, cancelable: true });

describe.each(["editcontext", "contenteditable"] as const)("read-only, %s", (input) => {
  it("keeps the text box role and the focus, says it is read-only, and is no longer a place to type", () => {
    const { el, view } = mount(input, paragraphs("one"), { readOnly: true });
    expect(view.isReadOnly).toBe(true);
    expect(el.getAttribute("role")).toBe("textbox");
    expect(el.getAttribute("aria-readonly")).toBe("true");
    expect(el.tabIndex).toBe(0);
    expect(document.activeElement).toBe(el);
    expect(el.hasAttribute("contenteditable")).toBe(false);
    expect(el.editContext ?? null).toBeNull();
  });

  it("leaves the document as it is for every key, input, paste and cut", () => {
    const { el, editor, view } = mount(input, paragraphs("one", "two"), {}, range("p1", 0, 3));
    editor.run("toggleMark", { type: "bold" });
    const before = editor.doc;
    view.setReadOnly(true);
    editor.calls.length = 0;
    const keys = [
      ...["Enter", "Backspace", "Delete", "Tab"].map((name) => key(name)),
      key("Tab", { shiftKey: true }),
      ...["b", "i", "u", "e", "z", "y"].map((name) => mod(name)),
      mod("Z", { shiftKey: true }),
      mod("8", { shiftKey: true, code: "Digit8" }),
    ];
    for (const event of keys) el.dispatchEvent(event);
    for (const type of ["insertText", "insertParagraph", "insertLineBreak", "deleteContentBackward", "deleteByCut", "formatBold", "historyUndo", "insertFromDrop"]) el.dispatchEvent(beforeInput(type, "x"));
    el.dispatchEvent(clipboard("paste", { "text/plain": "pasted", "text/html": "<p>pasted</p>" }).event);
    el.dispatchEvent(clipboard("cut").event);
    expect(editor.doc).toBe(before);
    expect(editor.calls).toEqual([]);
  });

  it("leaves Tab to the browser, also in a table's last cell", () => {
    const cell = (id: string) => ({ id, type: "table_cell", attrs: { column: `c${id}` }, children: [{ id: `p${id}`, type: "paragraph", content: [{ text: id }] }] });
    const doc: Doc = { blocks: [{ id: "t", type: "table", children: [{ id: "ca", type: "table_column" }, { id: "cb", type: "table_column" }, { id: "r", type: "table_row", children: [cell("a"), cell("b")] }] }] };
    const { el, editor } = mount(input, doc, { readOnly: true }, range("pa", 0, 0));
    for (const block of ["pa", "pb"]) {
      editor.select(range(block, 0, 0));
      const tab = key("Tab");
      el.dispatchEvent(tab);
      expect(tab.defaultPrevented).toBe(false);
      expect(editor.selection).toEqual(range(block, 0, 0));
    }
    expect(editor.doc).toEqual(doc);
  });

  it("still selects everything with Mod+A, and shows remote and app changes", () => {
    const { el, editor } = mount(input, paragraphs("one", "two"), { readOnly: true });
    const all = mod("a");
    el.dispatchEvent(all);
    expect(all.defaultPrevented).toBe(true);
    expect(editor.selection).toEqual({ kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: "p2", offset: 3 } });
    const op: Operation = { type: "insert_inline", blockId: "p2", offset: 3, inlines: [{ text: " more" }] };
    expect(editor.apply({ ops: [op], actor: { kind: "user", id: "ben" } }).ok).toBe(true);
    expect(editor.run("toggleMark", { type: "bold" }).ok).toBe(true);
    expect(el.textContent).toBe("onetwo more");
    expect(el.querySelector("strong")?.textContent).toBe("one");
  });

  it("switches while open: the selection and focus stay, and typing works again", () => {
    const { el, editor, view } = mount(input, paragraphs("one"), {}, range("p1", 1, 2));
    view.setReadOnly(true);
    expect(editor.selection).toEqual(range("p1", 1, 2));
    expect(view.selectionFromDOM()).toEqual(range("p1", 1, 2));
    expect(document.activeElement).toBe(el);
    view.setReadOnly(false);
    expect(view.isReadOnly).toBe(false);
    expect(el.hasAttribute("aria-readonly")).toBe(false);
    expect(document.activeElement).toBe(el);
    expect(editor.selection).toEqual(range("p1", 1, 2));
    if (input === "editcontext") editContext!.type(1, 2, "X");
    else el.dispatchEvent(beforeInput("insertText", "X"));
    expect(docText(editor.doc)).toBe("oXe");
  });

  it("commits what an input method was composing, once, and ignores the rest of the composition", () => {
    const { el, editor, view } = mount(input, paragraphs("ab"), {}, range("p1", 1, 1));
    const context = editContext!;
    if (input === "editcontext") {
      context.dispatchEvent(new Event("compositionstart"));
      context.type(1, 1, "か");
    } else {
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      el.querySelector("p")!.firstChild!.nodeValue = "aかb";
    }
    view.setReadOnly(true);
    expect(docText(editor.doc)).toBe("aかb");
    if (input === "editcontext") {
      context.type(1, 2, "かな");
      context.dispatchEvent(new Event("compositionend"));
    } else el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "かな" }));
    expect(docText(editor.doc)).toBe("aかb");
    expect(el.textContent).toBe("aかb");
  });

  it("refuses the attrs a custom block's element asks for", () => {
    const counter = defineBlock({ type: "counter", element: "x-counter", spec: { kind: "atom", attrs: { count: { validate: (value) => typeof value === "number", default: 0 } } } });
    const el = document.createElement("div");
    document.body.append(el);
    const editor = createEditor({ blocks: [counter], doc: { blocks: [{ id: "k", type: "counter", attrs: { count: 1 } }] } });
    view = mountView(el, editor, { input, customBlocks: [counter], readOnly: true });
    const ask = () => el.querySelector("x-counter")!.dispatchEvent(new CustomEvent(ATTRS_CHANGE_EVENT, { detail: { attrs: { count: 2 } } }));
    ask();
    expect(editor.doc.blocks[0]!.attrs).toEqual({ count: 1 });
    view.setReadOnly(false);
    ask();
    expect(editor.doc.blocks[0]!.attrs).toEqual({ count: 2 });
  });

  it("takes its attributes off when destroyed", () => {
    const { el, view: mounted } = mount(input, paragraphs("one"), { readOnly: true });
    mounted.destroy();
    view = undefined;
    for (const name of ["role", "aria-readonly", "tabindex", "contenteditable"]) expect(el.hasAttribute(name)).toBe(false);
  });
});
