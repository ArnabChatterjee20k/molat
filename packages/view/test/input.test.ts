// @vitest-environment happy-dom
import type { Doc, Selection } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { normalizeKeyName } from "../src/keymap.ts";
import { diffText, rebaseChange } from "../src/text-change.ts";
import { docText, FakeController, paragraphs } from "./fake-controller.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
});

function mount(doc: Doc, selection?: Selection) {
  const el = document.createElement("div");
  document.body.append(el);
  const controller = new FakeController(doc, selection);
  view = mountView(el, controller, { input: "contenteditable" });
  el.focus();
  view.focus();
  return { el, controller, view };
}

const at = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });

function beforeInput(el: HTMLElement, inputType: string, init: InputEventInit = {}) {
  const event = new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(event);
  return event;
}

describe("beforeinput", () => {
  it("turns typing into insertText and cancels the browser's edit", () => {
    const { el, controller } = mount(paragraphs("ab"), at("p1", 1));
    const event = beforeInput(el, "insertText", { data: "X" });
    expect(event.defaultPrevented).toBe(true);
    expect(docText(controller.doc)).toBe("aXb");
    expect(el.textContent).toBe("aXb");
    expect(view!.selectionFromDOM()).toEqual(at("p1", 2));
  });

  it("maps Enter, Shift-Enter, Backspace and Delete to commands", () => {
    const { el, controller } = mount(paragraphs("abcd"), at("p1", 2));
    beforeInput(el, "insertParagraph");
    expect(docText(controller.doc)).toBe("ab\ncd");
    beforeInput(el, "deleteContentBackward");
    expect(docText(controller.doc)).toBe("abcd");
    expect(controller.selection).toEqual(at("p1", 2));
    beforeInput(el, "insertLineBreak");
    expect(docText(controller.doc)).toBe("ab[hard_break]cd");
    beforeInput(el, "deleteContentForward");
    expect(docText(controller.doc)).toBe("ab[hard_break]d");
    expect(controller.calls.map((c) => c.command)).toEqual(["splitBlock", "deleteBackward", "insertHardBreak", "deleteForward"]);
  });

  it("joins blocks on Backspace at a block start and keeps the DOM in step", () => {
    const { el, controller } = mount(paragraphs("one", "two"), at("p2", 0));
    beforeInput(el, "deleteContentBackward");
    expect(docText(controller.doc)).toBe("onetwo");
    expect(el.children.length).toBe(1);
    expect(view!.selectionFromDOM()).toEqual(at("p1", 3));
  });

  it("reads the DOM selection before acting, since selectionchange comes late", () => {
    const { el, controller } = mount(paragraphs("hello"), at("p1", 0));
    const text = el.firstElementChild!.firstChild!;
    document.getSelection()!.collapse(text, 5);
    beforeInput(el, "insertText", { data: "!" });
    expect(docText(controller.doc)).toBe("hello!");
  });

  it("deletes the browser's target range for word deletes", () => {
    const { el, controller } = mount(paragraphs("hello world"), at("p1", 11));
    const text = el.firstElementChild!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 6);
    range.setEnd(text, 11);
    const event = new InputEvent("beforeinput", { inputType: "deleteWordBackward", bubbles: true, cancelable: true });
    Object.defineProperty(event, "getTargetRanges", { value: () => [range] });
    el.dispatchEvent(event);
    expect(docText(controller.doc)).toBe("hello ");
  });

  it("toggles bold from formatBold and from Mod-b", () => {
    const { el, controller } = mount(paragraphs("abc"), { kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: "p1", offset: 2 } });
    beforeInput(el, "formatBold");
    expect(el.querySelector("strong")?.textContent).toBe("ab");
    const key = new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true, cancelable: true });
    el.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(true);
    expect(el.querySelector("strong")).toBeNull();
    expect(controller.calls.filter((c) => c.command === "toggleMark")).toHaveLength(2);
  });

  it("runs undo and redo from shortcuts", () => {
    const { el, controller } = mount(paragraphs("a"), at("p1", 1));
    beforeInput(el, "insertText", { data: "b" });
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }));
    expect(docText(controller.doc)).toBe("a");
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Z", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    expect(docText(controller.doc)).toBe("ab");
  });

  it("lets Tab move focus when there is nothing to indent", () => {
    const { el } = mount(paragraphs("a"), at("p1", 1));
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    el.dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(false);
  });

  it("cancels input types it has no command for", () => {
    const { el, controller } = mount(paragraphs("a"), at("p1", 1));
    expect(beforeInput(el, "insertOrderedList").defaultPrevented).toBe(true);
    expect(docText(controller.doc)).toBe("a");
  });

  it("restores blocks the browser changed when it wouldn't let us cancel", () => {
    const { el, controller } = mount(paragraphs("ab"), at("p1", 2));
    beforeInput(el, "insertText", { data: "c", cancelable: false });
    el.firstElementChild!.append("c"); // the browser's own edit
    el.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "c", bubbles: true }));
    expect(docText(controller.doc)).toBe("abc");
    expect(el.textContent).toBe("abc");
  });
});

describe("paste", () => {
  function paste(el: HTMLElement, data: Record<string, string>) {
    const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, "clipboardData", { value: { getData: (type: string) => data[type] ?? "" } });
    el.dispatchEvent(event);
    return event;
  }

  it("passes text/html and text/plain to the paste command", () => {
    const { el, controller } = mount(paragraphs("ab"), at("p1", 1));
    const event = paste(el, { "text/plain": "x\ny", "text/html": "<p>x</p><p>y</p>" });
    expect(event.defaultPrevented).toBe(true);
    expect(controller.calls.at(-1)).toEqual({ command: "paste", args: { html: "<p>x</p><p>y</p>", text: "x\ny" } });
    expect(docText(controller.doc)).toBe("ax\nyb");
  });

  it("falls back to insertText and splitBlock without a paste command", () => {
    const { el, controller } = mount(paragraphs("ab"), at("p1", 1));
    vi.spyOn(controller, "can").mockImplementation((command) => command !== "paste");
    paste(el, { "text/plain": "x\r\ny" });
    expect(docText(controller.doc)).toBe("ax\nyb");
    expect(controller.calls.map((c) => c.command)).toEqual(["insertText", "splitBlock", "insertText"]);
  });
});

describe("composition (contenteditable)", () => {
  it("leaves the DOM alone while composing and commits the composed text as one insertText", () => {
    vi.useFakeTimers();
    const { el, controller } = mount(paragraphs("ab"), at("p1", 1));
    const p = el.firstElementChild!;
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    // The browser edits the DOM while composing; nothing we do may touch it.
    const composing = beforeInput(el, "insertCompositionText", { data: "に", isComposing: true });
    expect(composing.defaultPrevented).toBe(false);
    (p.firstChild as Text).data = "aにほb";
    const text = p.firstChild!;
    document.getSelection()!.collapse(text, 3);
    controller.apply({ ops: [], actor: { kind: "user", id: "remote" } }); // a change during composition is deferred
    expect(p.firstChild).toBe(text);
    el.dispatchEvent(new CompositionEvent("compositionend", { data: "日本", bubbles: true }));
    (p.firstChild as Text).data = "a日本b"; // e.g. Safari's late insertFromComposition
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("a日本b");
    expect(controller.calls.filter((c) => c.command === "insertText")).toEqual([{ command: "insertText", args: { text: "日本" } }]);
    expect(el.textContent).toBe("a日本b");
    expect(controller.selection).toEqual(at("p1", 3));
  });

  it("commits before the next key when compositionend was just followed by typing", () => {
    vi.useFakeTimers();
    const { el, controller } = mount(paragraphs(""), at("p1", 0));
    const p = el.firstElementChild!;
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    p.prepend("か");
    document.getSelection()!.collapse(p.firstChild!, 1);
    el.dispatchEvent(new CompositionEvent("compositionend", { data: "か", bubbles: true }));
    beforeInput(el, "insertText", { data: "!" });
    expect(docText(controller.doc)).toBe("か!");
  });

  it("deletes a selection before composing over it", () => {
    vi.useFakeTimers();
    const { el, controller } = mount(paragraphs("abc", "def"), { kind: "text", anchor: { blockId: "p1", offset: 1 }, head: { blockId: "p2", offset: 1 } });
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    expect(docText(controller.doc)).toBe("aef");
    const p = el.firstElementChild!;
    (p.firstChild as Text).data = "aXef";
    document.getSelection()!.collapse(p.firstChild!, 2);
    el.dispatchEvent(new CompositionEvent("compositionend", { data: "X", bubbles: true }));
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("aXef");
  });

  it("keeps marks toggled on the caret for composed text", () => {
    vi.useFakeTimers();
    const { el, controller } = mount(paragraphs("ab"), at("p1", 2));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true, cancelable: true }));
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const p = el.firstElementChild!;
    (p.firstChild as Text).data = "ab日";
    document.getSelection()!.collapse(p.firstChild!, 3);
    el.dispatchEvent(new CompositionEvent("compositionend", { data: "日", bubbles: true }));
    vi.runAllTimers();
    expect(controller.doc.blocks[0]!.content).toEqual([{ text: "ab" }, { text: "日", marks: [{ type: "bold" }] }]);
  });

  it("commits after a remote insert earlier in the block (review probe: abc + RR@0 while composing X at the end)", () => {
    vi.useFakeTimers();
    const { el, controller } = mount(paragraphs("abc"), at("p1", 3));
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const p = el.firstElementChild!;
    (p.firstChild as Text).data = "abcX";
    document.getSelection()!.collapse(p.firstChild!, 4);
    controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "RR" }] }], actor: { kind: "agent", id: "a" }, addToHistory: false });
    el.dispatchEvent(new CompositionEvent("compositionend", { data: "X", bubbles: true }));
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("RRabcX");
  });

  it("keeps the composed text when a change lands between compositionend and the commit", () => {
    vi.useFakeTimers();
    const { el, controller } = mount(paragraphs("ab"), at("p1", 2));
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const p = el.firstElementChild!;
    (p.firstChild as Text).data = "abX";
    document.getSelection()!.collapse(p.firstChild!, 3);
    el.dispatchEvent(new CompositionEvent("compositionend", { data: "X", bubbles: true }));
    controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "Z" }] }], actor: { kind: "user", id: "remote" }, addToHistory: false });
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("ZabX");
  });

  it("commits at the right place when the block changed during composition", () => {
    vi.useFakeTimers();
    const { el, controller } = mount(paragraphs("ab"), at("p1", 2));
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const p = el.firstElementChild!;
    (p.firstChild as Text).data = "abX";
    document.getSelection()!.collapse(p.firstChild!, 3);
    // A collaborator inserts at the start meanwhile.
    controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "Z" }] }], actor: { kind: "user", id: "remote" }, addToHistory: false });
    el.dispatchEvent(new CompositionEvent("compositionend", { data: "X", bubbles: true }));
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("ZabX");
    expect(el.textContent).toBe("ZabX");
  });

  it("ignores keys sent to the input method", () => {
    const { el, controller } = mount(paragraphs("a"), at("p1", 1));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, keyCode: 229, bubbles: true, cancelable: true }));
    expect(controller.calls).toEqual([]);
  });
});

describe("input rules", () => {
  it("turns '# ' at a block start into a heading", () => {
    const { el, controller } = mount(paragraphs("#"), at("p1", 1));
    beforeInput(el, "insertText", { data: " " });
    expect(controller.doc.blocks[0]).toMatchObject({ type: "heading", attrs: { level: 1 }, content: [] });
    expect(el.firstElementChild?.tagName).toBe("H1");
  });

  it("doesn't run in a code block or in code-marked text", () => {
    const { el, controller } = mount({ blocks: [{ id: "c", type: "code_block", content: [{ text: "#" }] }] }, at("c", 1));
    beforeInput(el, "insertText", { data: " " });
    expect(controller.doc.blocks[0]).toMatchObject({ type: "code_block", content: [{ text: "# " }] });
    view!.destroy();
    document.body.replaceChildren();
    const second = mount({ blocks: [{ id: "p", type: "paragraph", content: [{ text: "#", marks: [{ type: "code" }] }] }] }, at("p", 1));
    beforeInput(second.el, "insertText", { data: " " });
    expect(second.controller.doc.blocks[0]!.type).toBe("paragraph");
  });

  it("doesn't run in a block whose schema allows no marks", () => {
    const el = document.createElement("div");
    document.body.append(el);
    const controller = new FakeController(paragraphs("#"), at("p1", 1));
    view = mountView(el, controller, {
      input: "contenteditable",
      schema: { blocks: { paragraph: { kind: "text", marks: [] } }, marks: {}, atoms: {}, topLevel: ["paragraph"], defaultBlock: "paragraph" },
    });
    el.focus();
    view.focus();
    beforeInput(el, "insertText", { data: " " });
    expect(controller.doc.blocks[0]!.type).toBe("paragraph");
  });

  it("does nothing when the controller can't run the rule's command", () => {
    const { el, controller } = mount(paragraphs("-"), at("p1", 1));
    beforeInput(el, "insertText", { data: " " });
    expect(docText(controller.doc)).toBe("- ");
  });
});

describe("diffText", () => {
  it("finds the one replacement between two texts", () => {
    expect(diffText("ab", "ab")).toBeNull();
    expect(diffText("ab", "aXb")).toEqual({ from: 1, to: 1, text: "X" });
    expect(diffText("abc", "ac")).toEqual({ from: 1, to: 2, text: "" });
    expect(diffText("hello", "help")).toEqual({ from: 3, to: 5, text: "p" });
  });

  it("uses the caret to place an insert next to equal text", () => {
    expect(diffText("aa", "aaa", 1)).toEqual({ from: 0, to: 0, text: "a" });
  });

  it("moves a change past an earlier one and gives up on overlap", () => {
    const change = { from: 2, to: 2, text: "X" };
    expect(rebaseChange(change, null)).toBe(change);
    expect(rebaseChange(change, { from: 0, to: 0, text: "ZZ" })).toEqual({ from: 4, to: 4, text: "X" });
    expect(rebaseChange(change, { from: 3, to: 4, text: "" })).toBe(change);
    expect(rebaseChange({ from: 1, to: 3, text: "X" }, { from: 2, to: 2, text: "Q" })).toBeNull();
  });

  it("never splits a surrogate pair", () => {
    expect(diffText("😀", "😃")).toEqual({ from: 0, to: 2, text: "😃" });
  });
});

describe("key names", () => {
  it("normalizes modifiers and Mod per platform", () => {
    expect(normalizeKeyName("Shift-Mod-Z", false)).toBe("Mod-Shift-z");
    expect(normalizeKeyName("Mod-Shift-z", false)).toBe("Mod-Shift-z");
    expect(normalizeKeyName("Ctrl-b", false)).toBe("Mod-b");
    expect(normalizeKeyName("Ctrl-b", true)).toBe("Ctrl-b");
    expect(normalizeKeyName("Cmd-b", true)).toBe("Mod-b");
    expect(normalizeKeyName("Mod--", false)).toBe("Mod--");
  });
});
