// @vitest-environment happy-dom
import { ATTRS_CHANGE_EVENT, createEditor, defineBlock, ok } from "@molat/engine";
import type { Actor, Attrs, Block, Doc, Editor } from "@molat/engine";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { mountView, renderReadOnly, UNKNOWN_BLOCK_ATTR, type CustomBlockElement, type EditorView } from "../src/index.ts";

// A custom block for the tests: a counter whose text form is "+N" and which reads "+N" lines back.
const counter = defineBlock({
  type: "counter",
  spec: {
    kind: "atom",
    attrs: {
      count: { default: 0, validate: (value) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 1000 },
      label: { default: null, validate: (value) => value === null || (typeof value === "string" && value.length <= 20) },
    },
  },
  element: "test-counter",
  fromMarkdown: (line) => (/^\+\d{1,3}$/.test(line) ? { count: Number(line.slice(1)) } : null),
  toInlines: (block) => [{ text: `+${Number(block.attrs?.count ?? 0)}`, marks: [{ type: "bold" }] }],
  commands: { noop: () => ok({ ops: [] }) },
});

class TestCounter extends HTMLElement {
  attrs: Attrs = {};
  blockId = "";
  /** How many elements were ever made, to tell an in-place update from a rebuild. */
  static made = 0;
  constructor() {
    super();
    TestCounter.made++;
  }
  ask(attrs: Record<string, unknown>): void {
    this.dispatchEvent(new CustomEvent(ATTRS_CHANGE_EVENT, { bubbles: true, composed: true, detail: { attrs } }));
  }
}

beforeAll(() => customElements.define("test-counter", TestCounter));

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });

function mount(doc: Doc, actor: Actor = { kind: "user", id: "local" }): { el: HTMLElement; editor: Editor } {
  const editor = createEditor({ blocks: [counter], doc, actor });
  const el = document.createElement("div");
  document.body.append(el);
  view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, customBlocks: [counter] });
  return { el, editor };
}

const counterEl = (el: HTMLElement, id = "c") => el.querySelector(`[data-block-id="${id}"]`) as TestCounter;

function paste(el: HTMLElement, text: string): void {
  const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? text : "") } });
  el.dispatchEvent(event);
}

function caret(editor: Editor, blockId: string, offset: number): void {
  editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId, offset }, head: { blockId, offset } }, addToHistory: false });
}

describe("custom block elements", () => {
  it("mounts the block's element with its attrs and id, read-only to the text editor", () => {
    const { el } = mount({ blocks: [paragraph("p"), { id: "c", type: "counter", attrs: { count: 2 } }] });
    const element = counterEl(el);
    expect(element).toBeInstanceOf(TestCounter);
    expect((element as unknown as CustomBlockElement).attrs).toEqual({ count: 2 });
    expect(element.blockId).toBe("c");
    expect(element.contentEditable).toBe("false");
  });

  it("turns an attrs-change event into an undoable transaction, updating the same element in place", () => {
    const { el, editor } = mount({ blocks: [paragraph("p"), { id: "c", type: "counter", attrs: { count: 2 } }] });
    const element = counterEl(el);
    const made = TestCounter.made;
    element.ask({ count: 3, label: "hits" });
    expect(editor.doc.blocks[1]!.attrs).toEqual({ count: 3, label: "hits" });
    expect(counterEl(el)).toBe(element);
    expect(element.attrs).toEqual({ count: 3, label: "hits" });
    expect(TestCounter.made).toBe(made);

    element.ask({ label: undefined });
    expect(editor.doc.blocks[1]!.attrs).toEqual({ count: 3 });

    editor.run("undo");
    editor.run("undo");
    expect(editor.doc.blocks[1]!.attrs).toEqual({ count: 2 });
    expect(element.attrs).toEqual({ count: 2 });
    editor.run("redo");
    expect(element.attrs).toEqual({ count: 3, label: "hits" });
  });

  it("takes an attrs-change event that doesn't bubble", () => {
    const { el, editor } = mount({ blocks: [paragraph("p"), { id: "c", type: "counter", attrs: { count: 2 } }] });
    counterEl(el).dispatchEvent(new CustomEvent(ATTRS_CHANGE_EVENT, { detail: { attrs: { count: 5 } } }));
    expect(editor.doc.blocks[1]!.attrs).toEqual({ count: 5 });
  });

  it("reads each value of an attrs change once", () => {
    const { el, editor } = mount({ blocks: [paragraph("p"), { id: "c", type: "counter", attrs: { count: 2 } }] });
    let reads = 0;
    const attrs = {
      get count() {
        reads++;
        return reads === 1 ? 7 : undefined;
      },
    };
    counterEl(el).dispatchEvent(new CustomEvent(ATTRS_CHANGE_EVENT, { bubbles: true, detail: { attrs } }));
    expect(reads).toBe(1);
    expect(editor.doc.blocks[1]!.attrs).toEqual({ count: 7 });
  });

  it("hands the element a frozen copy, so mutating it can't change the document or its undo history", () => {
    const { el, editor } = mount({ blocks: [paragraph("p"), { id: "c", type: "counter", attrs: { count: 2 } }] });
    const element = counterEl(el);
    expect(element.attrs).toEqual({ count: 2 });
    expect(element.attrs).not.toBe(editor.doc.blocks[1]!.attrs);
    expect(Object.isFrozen(element.attrs)).toBe(true);
    expect(() => {
      (element.attrs as { count: number }).count++;
    }).toThrow(TypeError);
    element.ask({ count: 3 });
    expect(Object.getPrototypeOf(editor.doc.blocks[1]!.attrs)).toBe(Object.prototype);
    editor.run("undo");
    expect(editor.doc.blocks[1]!.attrs).toEqual({ count: 2 });
    expect(element.attrs).toEqual({ count: 2 });
  });

  it("refuses hostile attrs changes and leaves the document as it was", () => {
    const { el, editor } = mount({ blocks: [paragraph("p"), { id: "c", type: "counter", attrs: { count: 2 } }] });
    const element = counterEl(el);
    const before = editor.doc;
    const hostile: Record<string, unknown>[] = [
      { count: "3" },
      { count: 5000 },
      { extra: 1 },
      { constructor: 1 },
      JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>,
      { label: () => "x" },
      { label: document.body },
      { label: "x".repeat(300_000) },
    ];
    for (const attrs of hostile) element.ask(attrs);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    element.ask(cyclic);
    element.dispatchEvent(new CustomEvent(ATTRS_CHANGE_EVENT, { bubbles: true, detail: null }));
    element.dispatchEvent(new CustomEvent(ATTRS_CHANGE_EVENT, { bubbles: true, detail: { attrs: [1, 2] } }));
    expect(editor.doc).toBe(before);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(editor.can("undo")).toBe(false);
  });

  it("ignores attrs-change events from anything but a custom block's own element", () => {
    const { el, editor } = mount({ blocks: [paragraph("p", "x"), { id: "c", type: "counter", attrs: { count: 2 } }] });
    const before = editor.doc;
    const inner = document.createElement("span");
    counterEl(el).append(inner);
    inner.dispatchEvent(new CustomEvent(ATTRS_CHANGE_EVENT, { bubbles: true, detail: { attrs: { count: 9 } } }));
    el.querySelector('[data-block-id="p"]')!.dispatchEvent(new CustomEvent(ATTRS_CHANGE_EVENT, { bubbles: true, detail: { attrs: { count: 9 } } }));
    expect(editor.doc).toBe(before);
  });
});

describe("events from inside a custom block's element", () => {
  function inner(el: HTMLElement): HTMLButtonElement {
    const element = counterEl(el);
    const root = element.shadowRoot ?? element.attachShadow({ mode: "open" });
    const button = document.createElement("button");
    root.append(button);
    return button;
  }

  it("leaves keys, paste and input to the element", () => {
    const { el, editor } = mount({ blocks: [paragraph("p", "ab"), { id: "c", type: "counter", attrs: { count: 2 } }] });
    caret(editor, "p", 1);
    const before = editor.doc;
    const button = inner(el);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true });
    button.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
    const pasted = new Event("paste", { bubbles: true, composed: true, cancelable: true });
    Object.defineProperty(pasted, "clipboardData", { value: { getData: () => "zz" } });
    button.dispatchEvent(pasted);
    expect(pasted.defaultPrevented).toBe(false);
    const typed = new InputEvent("beforeinput", { inputType: "insertText", data: "q", bubbles: true, composed: true, cancelable: true });
    button.dispatchEvent(typed);
    expect(typed.defaultPrevented).toBe(false);
    expect(editor.doc).toBe(before);
  });

  it("handles paste inside a text custom block itself", () => {
    class TestNote extends HTMLElement {
      attrs: Attrs = {};
    }
    customElements.define("test-note", TestNote);
    const note = defineBlock({ type: "note", spec: { kind: "text" }, element: "test-note" });
    const editor = createEditor({ blocks: [note], doc: { blocks: [{ id: "n", type: "note", content: [{ text: "ab" }] }] } });
    const el = document.createElement("div");
    document.body.append(el);
    view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, customBlocks: [note] });
    caret(editor, "n", 1);
    const text = el.querySelector("test-note")!.firstChild!;
    const pasted = new Event("paste", { bubbles: true, composed: true, cancelable: true });
    Object.defineProperty(pasted, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? "X" : "") } });
    text.dispatchEvent(pasted);
    expect(pasted.defaultPrevented).toBe(true);
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "aXb" }]);
  });

  it("selects the block on a click outside the element's controls, and leaves clicks on them alone", () => {
    const { el, editor } = mount({ blocks: [paragraph("p", "ab"), { id: "c", type: "counter", attrs: { count: 2 } }] });
    const button = inner(el);
    const onControl = new MouseEvent("mousedown", { button: 0, bubbles: true, composed: true, cancelable: true });
    button.dispatchEvent(onControl);
    expect(onControl.defaultPrevented).toBe(false);
    expect(editor.selection.kind).toBe("text");
    const onBlock = new MouseEvent("mousedown", { button: 0, bubbles: true, composed: true, cancelable: true });
    counterEl(el).dispatchEvent(onBlock);
    expect(onBlock.defaultPrevented).toBe(true);
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
  });

  it("leaves the selection alone on a press inside a shadow host that is in no block", () => {
    const { editor } = mount({ blocks: [paragraph("p", "ab"), { id: "c", type: "counter", attrs: { count: 2 } }] });
    caret(editor, "p", 1);
    const selection = editor.selection;
    const host = document.createElement("div");
    view!.dom.append(host);
    const button = document.createElement("button");
    host.attachShadow({ mode: "open" }).append(button);
    const press = new MouseEvent("mousedown", { button: 0, bubbles: true, composed: true, cancelable: true });
    button.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(false);
    expect(editor.selection).toBe(selection);
  });

  it("reports an element whose attrs setter throws, and renders the rest of the document", () => {
    class Faulty extends HTMLElement {
      set attrs(_value: Attrs) {
        throw new Error("faulty element");
      }
    }
    customElements.define("faulty-block", Faulty);
    const faulty = defineBlock({ type: "faulty", spec: { kind: "atom" }, element: "faulty-block" });
    const reported: unknown[] = [];
    const original = globalThis.reportError;
    globalThis.reportError = (error: unknown) => reported.push(error);
    try {
      const editor = createEditor({ blocks: [faulty], doc: { blocks: [{ id: "f", type: "faulty" }, paragraph("p", "after")] } });
      const el = document.createElement("div");
      document.body.append(el);
      view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, customBlocks: [faulty] });
      expect(el.querySelector('[data-block-id="p"]')?.textContent).toBe("after");
      expect(reported).toHaveLength(1);
    } finally {
      globalThis.reportError = original;
    }
  });
});

describe("pasting a line a custom block recognizes", () => {
  it("on an empty line: the block goes in, and undo turns it back into its text form", () => {
    const { el, editor } = mount({ blocks: [paragraph("a", "first"), paragraph("p")] });
    caret(editor, "p", 0);
    paste(el, "  +7\n");
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "counter", "paragraph"]);
    expect(editor.doc.blocks[1]!.attrs).toEqual({ count: 7 });
    expect(editor.doc.blocks[2]).toEqual(paragraph("p"));
    expect(editor.selection).toEqual({ kind: "text", anchor: { blockId: "p", offset: 0 }, head: { blockId: "p", offset: 0 } });
    expect(counterEl(el, editor.doc.blocks[1]!.id)).toBeInstanceOf(TestCounter);

    editor.run("undo");
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "paragraph"]);
    expect(editor.doc.blocks[1]!.content).toEqual([{ text: "+7", marks: [{ type: "bold" }] }]);
    editor.run("undo");
    expect(editor.doc.blocks[1]).toEqual(paragraph("p"));
  });

  it("is attributed to the controller's actor when the view is given none", () => {
    const ana: Actor = { kind: "user", id: "ana" };
    const { el, editor } = mount({ blocks: [paragraph("a", "first"), paragraph("p")] }, ana);
    caret(editor, "p", 0);
    const actors: Actor[] = [];
    editor.subscribe((change) => actors.push(change.actor));
    paste(el, "  +7\n");
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "counter", "paragraph"]);
    expect(actors.length).toBeGreaterThan(0);
    expect(actors.every((actor) => actor.kind === ana.kind && actor.id === ana.id)).toBe(true);
  });

  it("inside text: pastes as it was copied", () => {
    const { el, editor } = mount({ blocks: [paragraph("p", "ab")] });
    caret(editor, "p", 1);
    paste(el, "+7");
    expect(editor.doc.blocks).toEqual([paragraph("p", "a+7b")]);
  });

  it("survives a definition whose toInlines returns nothing or something that isn't inline content", () => {
    for (const output of [undefined, [null], [{ text: "x", marks: "bold" }]]) {
      const broken = defineBlock({ type: "broken", spec: { kind: "atom" }, fromMarkdown: () => ({}), toInlines: () => output as never });
      const editor = createEditor({ blocks: [broken], doc: { blocks: [paragraph("p")] } });
      const el = document.createElement("div");
      document.body.append(el);
      view?.destroy();
      view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, customBlocks: [broken] });
      caret(editor, "p", 0);
      expect(() => paste(el, "x"), JSON.stringify(output) ?? "undefined").not.toThrow();
      expect(editor.doc.blocks).toEqual([paragraph("p", "x")]);
    }
  });

  it("anything else pastes as plain text", () => {
    const { el, editor } = mount({ blocks: [paragraph("p")] });
    caret(editor, "p", 0);
    paste(el, "+7 and more");
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "+7 and more" }]);
  });

  it("stays literal text in code", () => {
    const { el, editor } = mount({ blocks: [{ id: "code", type: "code_block", content: [] }] });
    caret(editor, "code", 0);
    paste(el, "+7");
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["code_block"]);
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "+7" }]);
  });
});

describe("a custom block this client doesn't define", () => {
  it("is shown read-only with its type and kept in the document", () => {
    const doc: Doc = { blocks: [paragraph("p", "x"), { id: "c", type: "counter", attrs: { count: 2 } }] };
    // The view alone (the engine refuses the type until #85): render with a schema that lacks it.
    const editor = createEditor({ blocks: [counter], doc });
    const el = document.createElement("div");
    document.body.append(el);
    view = mountView(el, editor, { input: "contenteditable", schema: { ...editor.schema.spec, blocks: { paragraph: { kind: "text" } } } });
    const placeholder = el.querySelector('[data-block-id="c"]')!;
    expect(placeholder.hasAttribute(UNKNOWN_BLOCK_ATTR)).toBe(true);
    expect(placeholder.textContent).toBe("Unsupported block: counter");
    expect(placeholder.getAttribute("contenteditable")).toBe("false");
    expect(editor.doc.blocks[1]).toEqual(doc.blocks[1]);
  });
});

describe("what a custom block's element is given", () => {
  it("is only the attrs the block declares, at mount and on every update", () => {
    const stored = { count: 2, html: "<img src=x onerror=alert(1)>" };
    const { el, editor } = mount({ blocks: [paragraph("p"), { id: "c", type: "counter", attrs: stored }] });
    const element = counterEl(el);
    expect(editor.doc.blocks[1]!.attrs).toEqual(stored);
    expect(element.attrs).toEqual({ count: 2 });

    element.ask({ count: 3 });
    expect(editor.doc.blocks[1]!.attrs).toEqual({ ...stored, count: 3 });
    expect(element.attrs).toEqual({ count: 3 });
    expect(Object.keys(element.attrs)).toEqual(["count"]);
  });

  it("is an empty attrs object for a block with none stored", () => {
    const { el } = mount({ blocks: [{ id: "c", type: "counter" }] });
    expect(counterEl(el).attrs).toEqual({});
  });
});

describe("controls inside a text custom block's element", () => {
  class TestCallout extends HTMLElement {
    attrs: Attrs = {};
  }
  if (!customElements.get("test-callout")) customElements.define("test-callout", TestCallout);
  const callout = defineBlock({ type: "callout_box", spec: { kind: "text" }, element: "test-callout" });

  function mountCallout(mode: "open" | "closed" = "open"): { el: HTMLElement; editor: Editor; input: HTMLInputElement; element: HTMLElement } {
    const editor = createEditor({ blocks: [callout], doc: { blocks: [{ id: "n", type: "callout_box", content: [{ text: "ab" }] }] } });
    const el = document.createElement("div");
    document.body.append(el);
    view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec, customBlocks: [callout] });
    caret(editor, "n", 1);
    const element = el.querySelector("test-callout") as HTMLElement;
    const input = document.createElement("input");
    element.attachShadow({ mode }).append(input);
    return { el, editor, input, element };
  }

  it("leaves keys, paste and input from a control in its shadow root to the control", () => {
    const { editor, input } = mountCallout();
    const before = editor.doc;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true });
    input.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(false);
    const pasted = new Event("paste", { bubbles: true, composed: true, cancelable: true });
    Object.defineProperty(pasted, "clipboardData", { value: { getData: () => "zz" } });
    input.dispatchEvent(pasted);
    expect(pasted.defaultPrevented).toBe(false);
    const typed = new InputEvent("beforeinput", { inputType: "insertText", data: "q", bubbles: true, composed: true, cancelable: true });
    input.dispatchEvent(typed);
    expect(typed.defaultPrevented).toBe(false);
    expect(editor.doc).toBe(before);
  });

  it("leaves events from a control in a closed shadow root to the control", () => {
    const { editor, element, input } = mountCallout("closed");
    const before = editor.doc;
    // Focus in a closed root's control makes the element the focused one, and events reach the view targeted at it.
    element.tabIndex = 0;
    element.focus();
    expect(document.activeElement).toBe(element);
    for (const target of [input, element]) {
      const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true, cancelable: true });
      target.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(false);
      const typed = new InputEvent("beforeinput", { inputType: "insertText", data: "q", bubbles: true, composed: true, cancelable: true });
      target.dispatchEvent(typed);
      expect(typed.defaultPrevented).toBe(false);
    }
    expect(editor.doc).toBe(before);
  });

  it("still handles paste and cut targeted at the element while the editor has focus", () => {
    const { el, editor, element } = mountCallout();
    view!.focus();
    expect(el.contains(document.activeElement)).toBe(true);
    const pasted = new Event("paste", { bubbles: true, composed: true, cancelable: true });
    Object.defineProperty(pasted, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? "X" : "") } });
    element.dispatchEvent(pasted);
    expect(pasted.defaultPrevented).toBe(true);
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "aXb" }]);

    const text = element.firstChild!;
    document.getSelection()!.setBaseAndExtent(text, 0, text, 1);
    const copied: Record<string, string> = {};
    const cut = new Event("cut", { bubbles: true, composed: true, cancelable: true });
    Object.defineProperty(cut, "clipboardData", { value: { getData: () => "", setData: (type: string, value: string) => (copied[type] = value) } });
    element.dispatchEvent(cut);
    expect(cut.defaultPrevented).toBe(true);
    expect(copied["text/plain"]).toBe("a");
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "Xb" }]);
  });

  it("leaves events from a part marked contenteditable=false to that part", () => {
    const { editor, element } = mountCallout();
    const picker = document.createElement("span");
    picker.setAttribute("contenteditable", "false");
    element.append(picker);
    const before = editor.doc;
    const typed = new InputEvent("beforeinput", { inputType: "insertText", data: "q", bubbles: true, composed: true, cancelable: true });
    picker.dispatchEvent(typed);
    expect(typed.defaultPrevented).toBe(false);
    expect(editor.doc).toBe(before);
  });

  it("still handles input in the block's own text", () => {
    const { editor, element } = mountCallout();
    const pasted = new Event("paste", { bubbles: true, composed: true, cancelable: true });
    Object.defineProperty(pasted, "clipboardData", { value: { getData: (type: string) => (type === "text/plain" ? "X" : "") } });
    element.firstChild!.dispatchEvent(pasted);
    expect(pasted.defaultPrevented).toBe(true);
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "aXb" }]);
  });
});

describe("custom blocks shown without editing", () => {
  it("are drawn by their element, with the block's attrs", () => {
    const el = document.createElement("div");
    document.body.append(el);
    renderReadOnly(el, { customBlocks: [counter] }).update([{ id: "c", type: "counter", attrs: { count: 7 } }]);
    expect(counterEl(el)).toBeInstanceOf(TestCounter);
    expect(counterEl(el).attrs).toEqual({ count: 7 });
  });
});
