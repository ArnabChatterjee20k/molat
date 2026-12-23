// @vitest-environment happy-dom
import type { Doc, Operation, Selection } from "@molat/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountView, type EditorView } from "../src/index.ts";
import { normalizeKeyName } from "../src/keymap.ts";
import { mapCompositionRange } from "../src/composition.ts";
import { diffText } from "../src/text-change.ts";
import { createTestEditor, docText, paragraphs } from "./editor.ts";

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
  const controller = createTestEditor(doc, selection);
  view = mountView(el, controller, { input: "contenteditable" });
  controller.view = view;
  el.focus();
  view.focus();
  return { el, controller, view };
}

const at = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });

/** The block the caret is in: after a composition starts over selected blocks, the empty paragraph that replaced them. */
function caretBlock(el: HTMLElement, controller: { selection: Selection }): HTMLElement {
  const sel = controller.selection;
  if (sel.kind !== "text") throw new Error("no caret");
  return el.querySelector<HTMLElement>(`[data-block-id="${sel.head.blockId}"]`)!;
}

/** What an IME does to the DOM: the block shows `text`, with the caret at `offset`. */
function composeInto(block: HTMLElement, text: string, offset: number): void {
  block.textContent = text;
  document.getSelection()!.collapse(block.firstChild!, offset);
}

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

  it("leaves a key that something else on the page has used, such as Tab choosing from a menu", () => {
    const { el, controller } = mount(paragraphs("abc"), { kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: "p1", offset: 2 } });
    const press = () => el.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true, cancelable: true }));
    const use = (event: Event) => event.preventDefault();
    window.addEventListener("keydown", use, true);
    press();
    window.removeEventListener("keydown", use, true);
    expect(el.querySelector("strong")).toBeNull();
    expect(controller.calls).toEqual([]);
    press();
    expect(el.querySelector("strong")?.textContent).toBe("ab");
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
    // The engine has no paste command yet (insertContent is #38): offer one, and check what the view asks it.
    vi.spyOn(controller, "can").mockImplementation((command) => command === "paste");
    const event = paste(el, { "text/plain": "x\ny", "text/html": "<p>x</p><p>y</p>" });
    expect(event.defaultPrevented).toBe(true);
    expect(controller.calls).toEqual([{ command: "paste", args: { html: "<p>x</p><p>y</p>", text: "x\ny" } }]);
  });

  it("falls back to insertText and splitBlock without a paste command", () => {
    const { el, controller } = mount(paragraphs("ab"), at("p1", 1));
    vi.spyOn(controller, "can").mockImplementation((command) => command !== "paste");
    paste(el, { "text/plain": "x\r\ny" });
    expect(docText(controller.doc)).toBe("ax\nyb");
    expect(controller.calls.map((c) => c.command)).toEqual(["insertText", "splitBlock", "insertText"]);
  });

  it("stops the fallback at the first refused command (a selected block the editor won't replace)", () => {
    for (const text of ["x\ny", "\ny"]) {
      const { el, controller } = mount(paragraphs("ab", "cd"), { kind: "blocks", blockIds: ["p2"] });
      vi.spyOn(controller, "can").mockImplementation((command) => command !== "paste");
      const run = controller.run.bind(controller);
      vi.spyOn(controller, "run").mockImplementation((command, args) =>
        command === "insertText" || command === "splitBlock" ? { ok: false, error: { code: "read_only_content", message: "refused" } } : run(command, args),
      );
      paste(el, { "text/plain": text });
      expect(docText(controller.doc)).toBe("ab\ncd");
      expect(vi.mocked(controller.run).mock.calls.map(([command]) => command), text).toEqual([text.startsWith("\n") ? "splitBlock" : "insertText"]);
    }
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

  // Edits that land while the IME composes "X" at the caret: (text, caret, ops, expected).
  const interleavings: [string, string, number, Operation[], string][] = [
    ["insert before", "abc", 3, [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "RR" }] }], "RRabcX\nzz"],
    ["insert after", "abcd", 2, [{ type: "insert_inline", blockId: "p1", offset: 3, inlines: [{ text: "S" }] }], "abXcSd\nzz"],
    [
      "inserts on both sides",
      "abcd",
      2,
      [
        { type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "R" }] },
        { type: "insert_inline", blockId: "p1", offset: 5, inlines: [{ text: "S" }] },
      ],
      "RabXcdS\nzz",
    ],
    ["a delete spanning the caret", "abcd", 2, [{ type: "remove_inline", blockId: "p1", offset: 1, length: 2 }], "aXd\nzz"],
    ["identical characters, insert before", "aa", 1, [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "a" }] }], "aaXa\nzz"],
    ["identical characters, delete before", "aab", 1, [{ type: "remove_inline", blockId: "p1", offset: 0, length: 1 }], "Xab\nzz"],
    ["split before the caret", "abcd", 3, [{ type: "split_block", blockId: "p1", offset: 1, newBlockId: "p9" }], "a\nbcXd\nzz"],
    ["split after the caret", "abcd", 1, [{ type: "split_block", blockId: "p1", offset: 3, newBlockId: "p9" }], "aXbc\nd\nzz"],
    ["block removed (kept, next to where the block was)", "ab", 1, [{ type: "remove_block", blockId: "p1" }], "Xzz"],
    [
      "block removed and re-inserted with the same id (like a remove)",
      "ab",
      1,
      [
        { type: "remove_block", blockId: "p1" },
        { type: "insert_inline", blockId: "p2", offset: 0, inlines: [{ text: "Q" }] },
      ],
      // The caret kept where the block was sits at the start of the next block; the engine moves a
      // caret forward past text inserted at it, so the composed text lands after Q.
      "QXzz",
    ],
  ];

  for (const [name, text, caret, ops, expected] of interleavings) {
    it(`commits composed text after a concurrent edit: ${name}`, () => {
      vi.useFakeTimers();
      const doc = paragraphs(text, "zz");
      const { el, controller } = mount(doc, at("p1", caret));
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      const p = el.firstElementChild!;
      (p.firstChild as Text).data = text.slice(0, caret) + "X" + text.slice(caret);
      document.getSelection()!.collapse(p.firstChild!, caret + 1);
      controller.apply({ ops, actor: { kind: "agent", id: "a" }, addToHistory: false });
      el.dispatchEvent(new CompositionEvent("compositionend", { data: "X", bubbles: true }));
      vi.runAllTimers();
      expect(docText(controller.doc)).toBe(expected);
      expect(el.textContent).toBe(docText(controller.doc).replace(/\n/g, ""));
    });
  }

  it("commits composed text into the block it was merged into", () => {
    vi.useFakeTimers();
    const { el, controller } = mount(paragraphs("ab", "cd"), at("p2", 1));
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const p2 = el.children[1]!;
    (p2.firstChild as Text).data = "cXd";
    document.getSelection()!.collapse(p2.firstChild!, 2);
    controller.apply({ ops: [{ type: "merge_block", blockId: "p2", intoBlockId: "p1" }], actor: { kind: "agent", id: "a" }, addToHistory: false });
    el.dispatchEvent(new CompositionEvent("compositionend", { data: "X", bubbles: true }));
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("abcXd");
    expect(el.textContent).toBe("abcXd");
  });

  it("composes over a selected block (a rule) like typing: the block is replaced", () => {
    vi.useFakeTimers();
    const doc: Doc = {
      blocks: [
        { id: "p", type: "paragraph", content: [{ text: "ab" }] },
        { id: "hr", type: "horizontal_rule" },
        { id: "z", type: "paragraph", content: [{ text: "zz" }] },
      ],
    };
    const { el, controller } = mount(doc, { kind: "blocks", blockIds: ["hr"] });
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    // The rule gives way to an empty paragraph in its place, which the composition fills.
    const typed = caretBlock(el, controller);
    const typedId = typed.getAttribute("data-block-id")!;
    expect(controller.doc.blocks.map((b) => b.id)).toEqual(["p", typedId, "z"]);
    expect(controller.calls.map((c) => c.command)).toEqual(["replaceSelectedBlocks"]);
    composeInto(typed, "か", 1);
    el.dispatchEvent(new CompositionEvent("compositionend", { data: "か", bubbles: true }));
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("ab\nか\nzz");
    expect(controller.doc.blocks.map((b) => b.id)).toEqual(["p", typedId, "z"]);
    expect([...el.children].map((c) => c.textContent)).toEqual(["ab", "か", "zz"]);
    expect(el.querySelector("hr")).toBeNull();
  });

  it("inserts composed text at the caret when the IME wrote it outside the caret's block", () => {
    vi.useFakeTimers();
    const doc: Doc = {
      blocks: [
        { id: "p", type: "paragraph", content: [{ text: "ab" }] },
        { id: "hr", type: "horizontal_rule" },
        { id: "z", type: "paragraph", content: [{ text: "zz" }] },
      ],
    };
    const { el, controller } = mount(doc, { kind: "blocks", blockIds: ["hr"] });
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    el.insertBefore(document.createTextNode("か"), el.lastChild); // where Chromium composes over a removed block
    // happy-dom's CompositionEvent drops `data`; browsers set it.
    const end = new CompositionEvent("compositionend", { bubbles: true });
    Object.defineProperty(end, "data", { value: "か" });
    el.dispatchEvent(end);
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("ab\nか\nzz");
    expect([...el.childNodes].map((n) => n.textContent)).toEqual(["ab", "か", "zz"]);
  });

  it("composes over a selected block when Chromium restarts the composition", () => {
    vi.useFakeTimers();
    const doc: Doc = {
      blocks: [
        { id: "p", type: "paragraph", content: [{ text: "ab" }] },
        { id: "hr", type: "horizontal_rule" },
        { id: "z", type: "paragraph", content: [{ text: "zz" }] },
      ],
    };
    const { el, controller } = mount(doc, { kind: "blocks", blockIds: ["hr"] });
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", keyCode: 229, bubbles: true, cancelable: true }));
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const typed = caretBlock(el, controller);
    expect(controller.doc.blocks.map((b) => b.id)).toEqual(["p", typed.getAttribute("data-block-id"), "z"]);
    composeInto(typed, "n", 1);
    // Replacing the rule made Chromium finish "n" and start over; the IME goes on composing.
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    composeInto(caretBlock(el, controller), "n日本", 3);
    const end = new CompositionEvent("compositionend", { bubbles: true });
    Object.defineProperty(end, "data", { value: "日本" });
    el.dispatchEvent(end);
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("ab\n日本\nzz");
    expect(controller.calls.map((c) => c.command)).toEqual(["replaceSelectedBlocks", "insertText"]);
  });

  it("keeps the selection on an IME keydown that no input follows (Shift, IME mode keys)", () => {
    const { el, controller } = mount(paragraphs("one"), { kind: "text", anchor: { blockId: "p1", offset: 1 }, head: { blockId: "p1", offset: 3 } });
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", code: "ShiftLeft", keyCode: 229, bubbles: true, cancelable: true }));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", code: "Lang1", keyCode: 229, bubbles: true, cancelable: true }));
    expect(docText(controller.doc)).toBe("one");
    expect(controller.calls).toEqual([]);
  });

  it("restores the DOM after an uncancellable delete that follows an IME keydown (Android)", () => {
    const { el, controller } = mount(paragraphs("abcdef"), { kind: "text", anchor: { blockId: "p1", offset: 2 }, head: { blockId: "p1", offset: 4 } });
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Unidentified", keyCode: 229, bubbles: true, cancelable: true }));
    const del = new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: false });
    el.dispatchEvent(del);
    // The browser deletes anyway: one more character than the selection.
    (el.firstElementChild!.firstChild as Text).data = "aef";
    el.dispatchEvent(new InputEvent("input", { inputType: "deleteContentBackward", bubbles: true }));
    expect(docText(controller.doc)).toBe("abef");
    expect(el.textContent).toBe("abef");
  });

  it("drops what Chromium committed when it restarts a composition (compositionstart twice)", () => {
    vi.useFakeTimers();
    const { el, controller } = mount(paragraphs("zz"), at("p1", 0));
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const p = el.firstElementChild!;
    (p.firstChild as Text).data = "nzz";
    document.getSelection()!.collapse(p.firstChild!, 1);
    // Chromium finished "n" as plain text and started over; the IME's composition goes on.
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    (p.firstChild as Text).data = "n日本zz";
    document.getSelection()!.collapse(p.firstChild!, 3);
    const end = new CompositionEvent("compositionend", { bubbles: true });
    Object.defineProperty(end, "data", { value: "日本" });
    el.dispatchEvent(end);
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("日本zz");
    expect(el.textContent).toBe("日本zz");
    expect(controller.calls.filter((c) => c.command === "insertText")).toEqual([{ command: "insertText", args: { text: "日本" } }]);
  });

  it("leaves nothing behind when a restarted composition is cancelled", () => {
    vi.useFakeTimers();
    const { el, controller } = mount(paragraphs("zz"), at("p1", 0));
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const p = el.firstElementChild!;
    (p.firstChild as Text).data = "nzz";
    document.getSelection()!.collapse(p.firstChild!, 1);
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    vi.runAllTimers();
    expect(docText(controller.doc)).toBe("zz");
    expect(el.textContent).toBe("zz");
  });

  it("deletes a selected block once when a delete key arrives as an IME keydown (Android)", () => {
    const doc: Doc = {
      blocks: [
        { id: "p", type: "paragraph", content: [{ text: "ab" }] },
        { id: "hr", type: "horizontal_rule" },
        { id: "z", type: "paragraph", content: [{ text: "zz" }] },
      ],
    };
    const { el, controller } = mount(doc, { kind: "blocks", blockIds: ["hr"] });
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Unidentified", keyCode: 229, bubbles: true, cancelable: true }));
    const del = beforeInput(el, "deleteContentBackward");
    expect(del.defaultPrevented).toBe(true);
    expect(docText(controller.doc)).toBe("ab\nzz");
    // The next key is a normal one again.
    beforeInput(el, "deleteContentBackward");
    expect(docText(controller.doc)).toBe("abzz");
  });

  it("commits once when Chromium ends a composition with insertText and no compositionend", () => {
    const doc: Doc = {
      blocks: [
        { id: "p", type: "paragraph", content: [{ text: "ab" }] },
        { id: "hr", type: "horizontal_rule" },
        { id: "z", type: "paragraph", content: [{ text: "zz" }] },
      ],
    };
    const { el, controller } = mount(doc, { kind: "blocks", blockIds: ["hr"] });
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    composeInto(caretBlock(el, controller), "か", 1);
    const commit = beforeInput(el, "insertText", { data: "か" });
    expect(commit.defaultPrevented).toBe(true);
    expect(docText(controller.doc)).toBe("ab\nか\nzz");
    expect([...el.children].map((c) => c.textContent)).toEqual(["ab", "か", "zz"]);
    // A late compositionend for the composition already committed changes nothing.
    const late = new CompositionEvent("compositionend", { bubbles: true });
    Object.defineProperty(late, "data", { value: "か" });
    el.dispatchEvent(late);
    beforeInput(el, "insertText", { data: "!" });
    expect(docText(controller.doc)).toBe("ab\nか!\nzz");
  });

  it("commits the insertText's data when the DOM holds something else (early commit)", () => {
    const doc: Doc = { blocks: [{ id: "z", type: "paragraph", content: [{ text: "zz" }] }] };
    const { el, controller } = mount(doc, at("z", 0));
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const z = el.querySelector('[data-block-id="z"]')!;
    // The DOM still shows the last preview reading; the IME commits the converted text.
    (z.firstChild as Text).data = "にほんzz";
    document.getSelection()!.collapse(z.firstChild!, 3);
    beforeInput(el, "insertText", { data: "日本" });
    expect(docText(controller.doc)).toBe("日本zz");
    expect(el.textContent).toBe("日本zz");
  });

  it("rebuilds the DOM and inserts the text when no caret can be made for a composition", () => {
    vi.useFakeTimers();
    const doc: Doc = { blocks: [{ id: "p", type: "paragraph", content: [{ text: "ab" }] }, { id: "hr", type: "horizontal_rule" }] };
    const { el, controller } = mount(doc, { kind: "blocks", blockIds: ["hr"] });
    const run = controller.run.bind(controller);
    vi.spyOn(controller, "run").mockImplementation((command, args) =>
      command === "replaceSelectedBlocks" ? { ok: false, error: { code: "refused", message: "refused" } } : run(command, args),
    );
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    el.append("か"); // where a browser might put it
    el.dispatchEvent(new CompositionEvent("compositionend", { data: "か", bubbles: true }));
    expect(docText(controller.doc)).toBe("ab");
    expect([...el.childNodes].map((n) => (n as Element).getAttribute?.("data-block-id"))).toEqual(["p", "hr"]);
  });

  it("ignores keys sent to the input method", () => {
    const { el, controller } = mount(paragraphs("a"), at("p1", 1));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, keyCode: 229, bubbles: true, cancelable: true }));
    expect(controller.calls).toEqual([]);
  });
});

describe("input rules", () => {
  it("undoes the change as one step that brings the typed marker back, for someone who wanted it as text", () => {
    for (const [typed, type] of [["# ", "heading"], ["- ", "bullet_list"], ["```", "code_block"]] as const) {
      const { el, controller } = mount(paragraphs(""), at("p1", 0));
      for (const character of typed) beforeInput(el, "insertText", { data: character });
      expect(controller.doc.blocks[0]!.type).toBe(type);
      controller.run("undo");
      expect(controller.doc.blocks[0]).toMatchObject({ type: "paragraph", content: [{ text: typed }] });
      expect(controller.selection).toEqual(at("p1", typed.length));
      view!.destroy();
      document.body.replaceChildren();
    }
  });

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
    const controller = createTestEditor(paragraphs("#"), at("p1", 1));
    view = mountView(el, controller, {
      input: "contenteditable",
      schema: { blocks: { paragraph: { kind: "text", marks: [] } }, marks: {}, atoms: {}, topLevel: ["paragraph"], defaultBlock: "paragraph" },
    });
    el.focus();
    view.focus();
    beforeInput(el, "insertText", { data: " " });
    expect(controller.doc.blocks[0]!.type).toBe("paragraph");
  });

  it.each([
    ["-", "bullet_list"],
    ["*", "bullet_list"],
    ["1.", "ordered_list"],
    ["[ ]", "task_list"],
  ])("turns '%s ' at a block start into a %s", (marker, type) => {
    const { el, controller } = mount(paragraphs(marker), at("p1", marker.length));
    beforeInput(el, "insertText", { data: " " });
    expect(controller.doc.blocks[0]!.type).toBe(type);
    expect(controller.doc.blocks[0]!.children?.length).toBe(1);
    expect(docText(controller.doc)).toBe("");
  });

  it("turns '> ' at a block start into a quote, and leaves it as typed inside one", () => {
    const { el, controller } = mount(paragraphs(">"), at("p1", 1));
    beforeInput(el, "insertText", { data: " " });
    expect(controller.doc.blocks).toMatchObject([{ type: "blockquote", children: [{ id: "p1", type: "paragraph", content: [] }] }]);
    expect(el.querySelector("blockquote")).not.toBeNull();
    beforeInput(el, "insertText", { data: ">" });
    beforeInput(el, "insertText", { data: " " });
    expect(controller.doc.blocks).toMatchObject([{ type: "blockquote", children: [{ id: "p1", content: [{ text: "> " }] }] }]);
  });

  it("does nothing when the controller can't run the rule's command", () => {
    const { el, controller } = mount(paragraphs("-"), at("p1", 1));
    vi.spyOn(controller, "can").mockImplementation((command) => command !== "toggleList");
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

  it("never splits a surrogate pair", () => {
    expect(diffText("😀", "😃")).toEqual({ from: 0, to: 2, text: "😃" });
  });
});

describe("mapCompositionRange", () => {
  const range = { blockId: "b", from: 2, to: 2 };
  const cases: [string, Operation[], ReturnType<typeof mapCompositionRange>][] = [
    ["insert before shifts right", [{ type: "insert_inline", blockId: "b", offset: 0, inlines: [{ text: "RR" }] }], { blockId: "b", from: 4, to: 4 }],
    ["insert at the caret goes first", [{ type: "insert_inline", blockId: "b", offset: 2, inlines: [{ type: "mention" }] }], { blockId: "b", from: 3, to: 3 }],
    ["insert after leaves it", [{ type: "insert_inline", blockId: "b", offset: 3, inlines: [{ text: "S" }] }], range],
    ["inserts on both sides", [
      { type: "insert_inline", blockId: "b", offset: 0, inlines: [{ text: "R" }] },
      { type: "insert_inline", blockId: "b", offset: 5, inlines: [{ text: "S" }] },
    ], { blockId: "b", from: 3, to: 3 }],
    ["remove before shifts left", [{ type: "remove_inline", blockId: "b", offset: 0, length: 1 }], { blockId: "b", from: 1, to: 1 }],
    ["remove spanning clamps to its start", [{ type: "remove_inline", blockId: "b", offset: 1, length: 2 }], { blockId: "b", from: 1, to: 1 }],
    ["other blocks are ignored", [{ type: "remove_inline", blockId: "c", offset: 0, length: 5 }], range],
    ["split before moves it to the new block", [{ type: "split_block", blockId: "b", offset: 1, newBlockId: "n" }], { blockId: "n", from: 1, to: 1 }],
    ["split at the caret keeps it at the end of the first block", [{ type: "split_block", blockId: "b", offset: 2, newBlockId: "n" }], range],
    ["merge moves it by the join offset", [{ type: "merge_block", blockId: "b", intoBlockId: "a", joinOffset: 7 }], { blockId: "a", from: 9, to: 9 }],
    ["merge without a join offset gives up", [{ type: "merge_block", blockId: "b", intoBlockId: "a" }], null],
    ["block removed gives up", [{ type: "remove_block", blockId: "b" }], null],
    ["removed and re-inserted with the same id gives up too", [
      { type: "remove_block", blockId: "b" },
      { type: "insert_block", parentId: null, index: 0, block: { id: "b", type: "paragraph", content: [] } },
    ], null],
    ["marks don't move it", [{ type: "add_mark", blockId: "b", from: 0, to: 4, mark: { type: "bold" } }], range],
  ];
  for (const [name, ops, expected] of cases) {
    it(name, () => expect(mapCompositionRange(range, ops)).toEqual(expected));
  }

  it("widens a replaced range for an insert inside it, and clamps both ends for an overlapping remove", () => {
    const replaced = { blockId: "b", from: 1, to: 4 };
    expect(mapCompositionRange(replaced, [{ type: "insert_inline", blockId: "b", offset: 2, inlines: [{ text: "Q" }] }])).toEqual({ blockId: "b", from: 1, to: 5 });
    expect(mapCompositionRange(replaced, [{ type: "remove_inline", blockId: "b", offset: 3, length: 3 }])).toEqual({ blockId: "b", from: 1, to: 3 });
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
