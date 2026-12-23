// @vitest-environment happy-dom
import { createEditor, defaultSchemaSpec } from "@molat/engine";
import type { Block, Doc, Editor, Selection } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { mountView, UNKNOWN_BLOCK_ATTR, type EditorView } from "../src/index.ts";
import { BLOCKS_TYPE } from "../src/copied-blocks.ts";
import { MAX_SHOWN_TEXT_LENGTH, MAX_SHOWN_TYPE_LENGTH } from "../src/render.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

const callout: Block = {
  id: "c",
  type: "callout_v9",
  attrs: { tone: "warn" },
  extra: { createdBy: "v9" },
  children: [
    { id: "cp", type: "paragraph", content: [{ text: "inside" }] },
    { id: "cq", type: "paragraph", content: [{ text: "more", marks: [{ type: "bold" }] }] },
  ],
};

/** A newer client's document: an unknown block, an unknown atom and an unknown mark. */
function newerDoc(): Doc {
  return {
    blocks: [
      { id: "p1", type: "paragraph", content: [{ text: "ab", marks: [{ type: "glow", attrs: { size: 2 } }] }, { type: "poll", attrs: { q: "?" } }, { text: "cd" }] },
      callout,
      { id: "note", type: "sticky_note", content: [{ text: "remember" }] },
      { id: "p2", type: "paragraph", content: [{ text: "end" }] },
    ],
  };
}

const at = (blockId: string, offset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });

function mount(doc: Doc = newerDoc(), selection: Selection = at("p2", 3)): { el: HTMLElement; editor: Editor } {
  const editor = createEditor({ doc, selection });
  const el = document.createElement("div");
  document.body.append(el);
  view = mountView(el, editor, { input: "contenteditable", schema: defaultSchemaSpec });
  el.focus();
  view.focus();
  return { el, editor };
}

function type(el: HTMLElement, data: string): void {
  el.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data, bubbles: true, cancelable: true }));
}

const saved = (editor: Editor): Doc => JSON.parse(JSON.stringify(editor.doc)) as Doc;

describe("content the schema doesn't know", () => {
  it("shows a block of unknown type as a read-only placeholder with its id, type and text", () => {
    const { el } = mount();
    const placeholder = el.querySelector<HTMLElement>('[data-block-id="c"]')!;
    expect(placeholder.hasAttribute(UNKNOWN_BLOCK_ATTR)).toBe(true);
    expect(placeholder.getAttribute("contenteditable")).toBe("false");
    expect(placeholder.querySelector(".molat-unknown-type")!.textContent).toBe("Unsupported block: callout_v9");
    expect(placeholder.querySelector(".molat-unknown-text")!.textContent).toBe("inside more");
    // Its children are part of the placeholder, not editable blocks of their own.
    expect(el.querySelector('[data-block-id="cp"]')).toBeNull();
    const note = el.querySelector<HTMLElement>('[data-block-id="note"]')!;
    expect(note.hasAttribute(UNKNOWN_BLOCK_ATTR)).toBe(true);
    expect(note.textContent).toBe("Unsupported block: sticky_noteremember");
  });

  it("shows an unknown atom as a read-only chip, and leaves text with an unknown mark unstyled", () => {
    const { el } = mount();
    const chip = el.querySelector<HTMLElement>('[data-block-id="p1"] [data-atom="poll"]')!;
    expect(chip.hasAttribute(UNKNOWN_BLOCK_ATTR)).toBe(true);
    expect(chip.getAttribute("contenteditable")).toBe("false");
    expect(chip.textContent).toBe("poll");
    const marked = el.querySelector<HTMLElement>('[data-mark="glow"]')!;
    expect(marked.tagName).toBe("SPAN");
    expect(marked.getAttribute("style")).toBeNull();
    expect(marked.textContent).toBe("ab");
    // Known atoms and blocks are shown as before.
    expect(el.querySelector('[data-block-id="p2"]')!.hasAttribute(UNKNOWN_BLOCK_ATTR)).toBe(false);
  });

  it("keeps the text around it editable", () => {
    const { el, editor } = mount(newerDoc(), at("p1", 4));
    type(el, "x");
    expect(editor.doc.blocks[0]!.content).toEqual([{ text: "ab", marks: [{ type: "glow", attrs: { size: 2 } }] }, { type: "poll", attrs: { q: "?" } }, { text: "cxd" }]);
    expect(el.querySelector('[data-block-id="p1"]')!.textContent).toBe("abpollcxd");
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: at("p2", 3), addToHistory: false });
    type(el, "!");
    expect(editor.doc.blocks[3]!.content).toEqual([{ text: "end!" }]);
  });

  it("does nothing when typing with the caret inside an unknown block", () => {
    for (const blockId of ["note", "cp"]) {
      const { el, editor } = mount(newerDoc(), at(blockId, 2));
      const before = editor.doc;
      type(el, "x");
      el.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
      el.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertParagraph", bubbles: true, cancelable: true }));
      expect(editor.doc).toBe(before);
      view?.destroy();
      document.body.replaceChildren();
    }
  });

  it("is selected as a whole block by a click, and can then be deleted", () => {
    const { el, editor } = mount();
    const label = el.querySelector<HTMLElement>('[data-block-id="c"] .molat-unknown-type')!;
    label.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["c"] });
    expect(el.querySelector('[data-block-id="c"]')!.classList.contains("molat-selected")).toBe(true);
    el.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
    expect(editor.doc.blocks.map((b) => b.id)).toEqual(["p1", "note", "p2"]);
    expect(el.querySelector('[data-block-id="c"]')).toBeNull();
  });

  describe("cut", () => {
    const select = (editor: Editor, selection: Selection) => editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: selection, addToHistory: false });
    const range = (a: [string, number], b: [string, number]): Selection => ({ kind: "text", anchor: { blockId: a[0], offset: a[1] }, head: { blockId: b[0], offset: b[1] } });
    const cut = (el: HTMLElement) => {
      const event = new ClipboardEvent("cut", { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
      el.dispatchEvent(event);
      return event;
    };
    const cutDoc = (): Doc => ({
      blocks: [
        { id: "p1", type: "paragraph", content: [{ text: "one" }] },
        callout,
        { id: "p2", type: "paragraph", content: [{ text: "two" }] },
      ],
    });
    /** The blocks a cut put on the clipboard. */
    const copiedOnto = (event: ClipboardEvent): Block[] => (JSON.parse(event.clipboardData!.getData(BLOCKS_TYPE)) as { blocks: Block[] }).blocks;
    /** What Backspace over the same selection does. */
    const deleted = (doc: Doc, selection: Selection): Doc => {
      const reference = createEditor({ doc, selection });
      reference.run("deleteSelection");
      return saved(reference);
    };

    it("over a range around an unknown block takes the block along, as it was, and one undo restores it", () => {
      const { el, editor } = mount(cutDoc(), at("p2", 0));
      const selection = range(["p1", 1], ["p2", 1]);
      select(editor, selection);
      const before = editor.doc;
      const event = cut(el);
      expect(event.defaultPrevented).toBe(true);
      expect(event.clipboardData!.getData("text/plain")).toContain("ne");
      expect(event.clipboardData!.getData("text/plain")).toContain("Unsupported block: callout_v9");
      expect(copiedOnto(event)).toContainEqual(callout);
      expect(saved(editor)).toEqual({ blocks: [{ id: "p1", type: "paragraph", content: [{ text: "owo" }] }] });
      editor.run("undo");
      expect(editor.doc).toEqual(before);
    });

    it("over a range containing an unknown atom takes the atom along", () => {
      const { el, editor } = mount();
      const selection = range(["p1", 1], ["p1", 4]);
      select(editor, selection);
      const event = cut(el);
      expect(event.clipboardData!.getData("text/plain")).not.toBe("");
      expect(copiedOnto(event)[0]!.content).toContainEqual({ type: "poll", attrs: { q: "?" } });
      expect(editor.doc.blocks[0]!.content).toEqual([{ text: "a", marks: [{ type: "glow", attrs: { size: 2 } }] }, { text: "d" }]);
    });

    it("removes a whole selected unknown block like Backspace does, and one undo restores it", () => {
      const { el, editor } = mount();
      const before = editor.doc;
      el.querySelector<HTMLElement>('[data-block-id="c"] .molat-unknown-type')!.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true, cancelable: true }));
      const event = cut(el);
      expect(event.clipboardData!.getData("text/plain")).toContain("Unsupported block: callout_v9");
      expect(editor.doc.blocks.map((b) => b.id)).toEqual(["p1", "note", "p2"]);
      editor.run("undo");
      expect(editor.doc).toEqual(before);
    });

    it("as the browser's own cut (deleteByCut) does the same deletion", () => {
      const { el, editor } = mount(cutDoc(), at("p2", 0));
      const selection = range(["p1", 1], ["p2", 1]);
      select(editor, selection);
      el.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteByCut", bubbles: true, cancelable: true }));
      expect(saved(editor)).toEqual(deleted(cutDoc(), selection));
      editor.run("undo");
      expect(saved(editor)).toEqual(cutDoc());
    });

    it("still cuts known text alone", () => {
      const { el, editor } = mount();
      select(editor, range(["p2", 0], ["p2", 2]));
      cut(el);
      expect(editor.doc.blocks[3]!.content).toEqual([{ text: "d" }]);
    });
  });

  it("styles placeholders with the muted text token, falling back to the page's text colour", () => {
    mount();
    const css = document.getElementById("molat-view-styles")!.textContent!;
    expect(css).not.toMatch(/GrayText/);
    expect(css).toMatch(/\[data-molat-unknown\] \{[^}]*color: var\(--molat-text-muted, inherit\)/);
  });

  it("follows remote changes to an unknown block's text", () => {
    const { el, editor } = mount();
    const peer = { kind: "user", id: "peer" } as const;
    const result = editor.applyRemote({ ops: [{ type: "insert_inline", blockId: "note", offset: 8, inlines: [{ text: " this" }] }], actor: peer, addToHistory: false });
    expect(result.ok).toBe(true);
    expect(el.querySelector('[data-block-id="note"] .molat-unknown-text')!.textContent).toBe("remember this");
  });

  it("is saved unchanged after edits around it", () => {
    const original = newerDoc();
    const { el, editor } = mount(newerDoc(), at("p2", 3));
    expect(saved(editor)).toEqual(original);
    type(el, "!");
    editor.apply({ ops: [], actor: { kind: "user", id: "local" }, selectionAfter: at("p1", 5), addToHistory: false });
    type(el, "?");
    const doc = saved(editor);
    expect(doc.blocks[1]).toEqual(original.blocks[1]);
    expect(doc.blocks[2]).toEqual(original.blocks[2]);
    expect(doc.blocks[0]!.content).toEqual([{ text: "ab", marks: [{ type: "glow", attrs: { size: 2 } }] }, { type: "poll", attrs: { q: "?" } }, { text: "cd?" }]);
    // Loading what was saved shows the same placeholders.
    view?.destroy();
    document.body.replaceChildren();
    const again = mount(doc);
    expect(again.el.querySelectorAll(`[${UNKNOWN_BLOCK_ATTR}]`)).toHaveLength(3);
  });

  it("has no empty type name on a block with none", () => {
    const { el } = mount({ blocks: [{ id: "u", type: "", content: [{ text: "kept" }] }, { id: "p", type: "paragraph", content: [] }] }, at("p", 0));
    expect(el.querySelector('[data-block-id="u"] .molat-unknown-type')!.textContent).toBe("Unsupported block");
  });

  it("shows type names and text from the document as text only, cut to a few hundred characters", () => {
    const hostileType = `<img src=x onerror="alert(1)">${"t".repeat(5000)}`;
    const doc: Doc = {
      blocks: [
        { id: "u", type: hostileType, content: [{ text: `<b>bold?</b>${"w".repeat(100_000)}` }] },
        { id: "p", type: "paragraph", content: [{ type: `<script>x</script>${"a".repeat(5000)}` }] },
      ],
    };
    const { el, editor } = mount(doc, at("p", 0));
    expect(el.querySelector("img, b, script")).toBeNull();
    const label = el.querySelector('[data-block-id="u"] .molat-unknown-type')!.textContent!;
    expect(label.startsWith('Unsupported block: <img src=x onerror="alert(1)">')).toBe(true);
    expect(label.length).toBe("Unsupported block: ".length + MAX_SHOWN_TYPE_LENGTH + 1);
    const text = el.querySelector('[data-block-id="u"] .molat-unknown-text')!.textContent!;
    expect(text.startsWith("<b>bold?</b>")).toBe(true);
    expect(text.length).toBe(MAX_SHOWN_TEXT_LENGTH + 1);
    expect(text.endsWith("…")).toBe(true);
    const chip = el.querySelector('[data-block-id="p"] [data-atom]')!.textContent!;
    expect(chip.length).toBe(MAX_SHOWN_TYPE_LENGTH + 1);
    expect(saved(editor)).toEqual(doc);
  });

  it("marks text cut where one block's text ends and the next begins", () => {
    const full = "f".repeat(MAX_SHOWN_TEXT_LENGTH);
    const doc: Doc = { blocks: [{ id: "u", type: "two_v9", children: [{ id: "a", type: "paragraph", content: [{ text: full }] }, { id: "b", type: "paragraph", content: [{ text: "more" }] }] }] };
    const { el } = mount(doc, { kind: "blocks", blockIds: ["u"] });
    expect(el.querySelector('[data-block-id="u"] .molat-unknown-text')!.textContent).toBe(`${full}…`);
  });

  it("renders a large unknown block within the time budget, reading only the start of its text", () => {
    // Many runs and deeply nested children: the preview stops once it has enough text.
    let deep: Block = { id: "d0", type: "paragraph", content: [{ text: "deep" }] };
    for (let i = 1; i < 90; i++) deep = { id: `d${i}`, type: "unknown_wrap", children: [deep] };
    const runs = Array.from({ length: 50_000 }, (_, i) => ({ text: `run${i} `, marks: [{ type: i % 2 ? "bold" : "italic" }] }));
    const doc: Doc = {
      blocks: [
        { id: "big", type: "huge_v9", content: runs },
        { id: "wide", type: "wide_v9", children: Array.from({ length: 20_000 }, (_, i) => ({ id: `w${i}`, type: "paragraph", content: [{ text: "x" }] })) },
        deep,
      ],
    };
    const editor = createEditor({ doc });
    const render = () => {
      const el = document.createElement("div");
      document.body.append(el);
      const shown = mountView(el, editor, { input: "contenteditable", schema: defaultSchemaSpec });
      shown.destroy();
      el.remove();
    };
    render();
    expect(timeFastest(render).ms).toBeLessThan(timeBudgetMs());
  });
});
