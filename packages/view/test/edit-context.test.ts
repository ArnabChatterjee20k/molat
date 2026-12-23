// @vitest-environment happy-dom
import { findSuggestions, type Doc, type Operation, type Selection } from "@molat/engine";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mountView, type EditorView, type RefusedEdit } from "../src/index.ts";
import { createTestEditor, docText, paragraphs } from "./editor.ts";

/** A stand-in for Chromium's EditContext: holds text and selection; the test plays the IME. */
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

  /** The IME replaces [from, to) with `text` and puts the caret after it, like a composition step. */
  compose(from: number, to: number, text: string): void {
    this.updateText(from, to, text);
    this.updateSelection(from + text.length, from + text.length);
    const event = Object.assign(new Event("textupdate"), {
      updateRangeStart: from,
      updateRangeEnd: to,
      text,
      selectionStart: from + text.length,
      selectionEnd: from + text.length,
    });
    this.dispatchEvent(event);
  }
}

let view: EditorView | undefined;
let editContext: FakeEditContext | undefined;
const win = window as unknown as { EditContext?: unknown };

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

const at = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });

function mount(doc: Doc, selection: Selection) {
  const el = document.createElement("div");
  document.body.append(el);
  const controller = createTestEditor(doc, selection);
  view = mountView(el, controller, { input: "editcontext" });
  controller.view = view;
  view.focus();
  return { el, controller, ec: editContext! };
}

describe("composition (EditContext)", () => {
  it("is the input path when the browser has EditContext", () => {
    mount(paragraphs("ab"), at("p1", 1));
    expect(view!.inputMode).toBe("editcontext");
  });

  it("commits a multi-step composition as one insertText", () => {
    const { controller, ec } = mount(paragraphs("ab"), at("p1", 1));
    ec.dispatchEvent(new Event("compositionstart"));
    ec.compose(1, 1, "n");
    ec.compose(1, 2, "に");
    ec.compose(1, 2, "日本");
    ec.dispatchEvent(new Event("compositionend"));
    expect(docText(controller.doc)).toBe("a日本b");
    expect(controller.calls.filter((c) => c.command === "insertText")).toEqual([{ command: "insertText", args: { text: "日本" } }]);
  });

  // The block composed in is removed by someone else mid-composition: the text stays near it.
  const removals: [string, Doc, Operation[], string][] = [
    ["a next block exists", paragraphs("ab", "zz"), [{ type: "remove_block", blockId: "p1" }], "Xzz"],
    ["only a previous block", paragraphs("zz", "ab"), [{ type: "remove_block", blockId: "p2" }], "zzX"],
  ];
  for (const [name, doc, ops, expected] of removals) {
    it(`keeps text composed in a block someone removes: ${name}`, () => {
      const composedIn = doc.blocks.find((b) => b.content?.[0] && "text" in b.content[0] && b.content[0].text === "ab")!.id;
      const { el, controller, ec } = mount(doc, at(composedIn, 1));
      ec.dispatchEvent(new Event("compositionstart"));
      ec.compose(1, 1, "X");
      controller.apply({ ops, actor: { kind: "agent", id: "a" }, addToHistory: false });
      ec.dispatchEvent(new Event("compositionend"));
      expect(docText(controller.doc)).toBe(expected);
      expect(el.textContent).toBe(expected);
    });
  }
});

describe("Enter with modifiers (EditContext)", () => {
  const presses: [string, KeyboardEventInit, string | null][] = [
    ["Enter", {}, "splitBlock"],
    ["Shift+Enter", { shiftKey: true }, "insertHardBreak"],
    ["Ctrl+Enter", { ctrlKey: true }, "splitBlock"],
    ["Meta+Enter", { metaKey: true }, "splitBlock"],
    ["Alt+Enter", { altKey: true }, "splitBlock"],
    // Mod+Alt+Enter is the page's suggestion shortcut: the view leaves it alone.
    ["Ctrl+Alt+Enter", { ctrlKey: true, altKey: true }, null],
    ["Meta+Alt+Enter", { metaKey: true, altKey: true }, null],
  ];
  for (const [name, modifiers, command] of presses) {
    it(`${name} runs ${command ?? "nothing"}`, () => {
      const { el, controller } = mount(paragraphs("ab"), at("p1", 1));
      const ran = controller.calls.length;
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...modifiers }));
      // Mod+Enter ticks a to-do item; outside one that is refused, and it is Enter.
      const applied = controller.calls.slice(ran).filter((call) => call.command !== "toggleChecked");
      expect(applied.map((call) => call.command)).toEqual(command ? [command] : []);
    });
  }
});

describe("suggestion mode (EditContext)", () => {
  function suggesting(doc: Doc, selection: Selection) {
    const mounted = mount(doc, selection);
    expect(mounted.controller.run("setSuggesting", { on: true }).ok).toBe(true);
    return mounted;
  }

  it("typed text is an insertion, with the caret after it", () => {
    const { el, controller, ec } = suggesting(paragraphs("one"), at("p1", 3));
    ec.compose(3, 3, "X");
    expect(docText(controller.doc)).toBe("oneX");
    expect(el.querySelector("ins")?.textContent).toBe("X");
    expect(findSuggestions(controller.doc)).toHaveLength(1);
    expect(controller.selection).toEqual(at("p1", 4));
  });

  it("a composition commits as one insertion", () => {
    const { el, controller, ec } = suggesting(paragraphs("ab"), at("p1", 1));
    ec.dispatchEvent(new Event("compositionstart"));
    ec.compose(1, 1, "n");
    ec.compose(1, 2, "に");
    ec.compose(1, 2, "日本");
    ec.dispatchEvent(new Event("compositionend"));
    expect(docText(controller.doc)).toBe("a日本b");
    expect(el.querySelector("ins")?.textContent).toBe("日本");
    expect(findSuggestions(controller.doc)).toHaveLength(1);
    expect(controller.selection).toEqual(at("p1", 3));
  });

  it("Backspace strikes the character before the caret and steps left", () => {
    const { el, controller } = suggesting(paragraphs("one"), at("p1", 3));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", code: "Backspace", bubbles: true, cancelable: true }));
    expect(docText(controller.doc)).toBe("one");
    expect(el.querySelector("del")?.textContent).toBe("e");
    expect(controller.selection).toEqual(at("p1", 2));
  });
});

describe("refused edits (EditContext)", () => {
  /** A line suggested for removal, in suggestion mode: nothing can be added to it. */
  function mountGoingAway() {
    const refused: RefusedEdit[] = [];
    const el = document.createElement("div");
    document.body.append(el);
    const doc: Doc = { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "old" }], suggestion: { kind: "remove", suggestion: "s1", author: { kind: "agent", id: "writer" } } }] };
    const controller = createTestEditor(doc, at("p1", 3));
    controller.run("setSuggesting", { on: true });
    view = mountView(el, controller, {
      input: "editcontext",
      onEditRefused: (edit) => {
        refused.push(edit);
        throw new Error("listener");
      },
    });
    controller.view = view;
    view.focus();
    return { el, ec: editContext!, refused };
  }

  beforeEach(() => vi.stubGlobal("reportError", () => {}));
  afterEach(() => vi.unstubAllGlobals());

  it("typing is passed on, and the EditContext and the DOM go back to the document's text, even when the listener throws", () => {
    const { el, ec, refused } = mountGoingAway();
    ec.compose(3, 3, "x");
    expect(refused.map((edit) => edit.command)).toEqual(["insertText"]);
    expect(ec.text).toBe("old");
    expect(ec.selectionStart).toBe(3);
    expect(el.textContent).toBe("old");
  });

  it("a composition is passed on once it ends, and leaves no trace", () => {
    const { el, ec, refused } = mountGoingAway();
    ec.dispatchEvent(new Event("compositionstart"));
    ec.compose(3, 3, "に");
    ec.compose(3, 4, "日本");
    expect(refused).toEqual([]);
    ec.dispatchEvent(new Event("compositionend"));
    expect(refused.map((edit) => edit.command)).toEqual(["insertText"]);
    expect(ec.text).toBe("old");
    expect(el.textContent).toBe("old");
  });
});
