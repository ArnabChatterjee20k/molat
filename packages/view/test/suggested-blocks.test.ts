// @vitest-environment happy-dom
// How a block's pending suggestion shows on its element.
import { createEditor, type Actor, type Block, type BlockSuggestion, type Doc } from "@molat/engine";
import { afterEach, describe, expect, it } from "vitest";
import { blockTypeName, mountView, renderReadOnly, type EditorView } from "../src/index.ts";

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

const ada: Actor = { kind: "user", id: "Ada" };
const suggested = (kind: BlockSuggestion["kind"], extra: Partial<BlockSuggestion> = {}): BlockSuggestion => ({ kind, suggestion: `s-${kind}`, author: ada, ...extra });
const para = (id: string, text: string, suggestion?: BlockSuggestion): Block => ({ id, type: "paragraph", content: [{ text }], ...(suggestion ? { suggestion } : {}) });

function mount(doc: Doc) {
  const editor = createEditor({ doc, actor: { kind: "user", id: "local" } });
  const el = document.createElement("div");
  document.body.append(el);
  view = mountView(el, editor, { input: "contenteditable", schema: editor.schema.spec });
  return { editor, block: (id: string) => el.querySelector<HTMLElement>(`[data-block-id="${id}"]`)! };
}

const marking = (el: HTMLElement) => [el.getAttribute("data-suggested-change"), el.getAttribute("data-block-suggestion"), el.getAttribute("aria-description")];

describe("blocks with a suggestion", () => {
  it("marks each kind on the block's element, and adds nothing to its text", () => {
    const { block } = mount({
      blocks: [
        para("a", "one"),
        para("b", "two", suggested("split", { from: "a" })),
        para("c", "three", suggested("join")),
        para("d", "four", suggested("remove")),
        para("e", "five", suggested("insert")),
        para("f", "six", suggested("set", { previous: { blockType: "heading", attrs: { level: 1 } } })),
      ],
    });
    expect(marking(block("a"))).toEqual([null, null, null]);
    expect(marking(block("b"))).toEqual(["split", "s-split", "Suggested paragraph break before this by Ada"]);
    expect(marking(block("c"))).toEqual(["join", "s-join", "Suggested joining to the paragraph before by Ada"]);
    expect(marking(block("d"))).toEqual(["remove", "s-remove", "Suggested removal by Ada"]);
    expect(marking(block("e"))).toEqual(["insert", "s-insert", "Suggested new block by Ada"]);
    expect(marking(block("f"))).toEqual(["set", "s-set", "Suggested change, was Heading 1, by Ada"]);
    expect(block("f").getAttribute("data-suggested-from")).toBe("was: Heading 1");
    expect(["b", "c", "d", "e", "f"].map((id) => block(id).textContent)).toEqual(["two", "three", "four", "five", "six"]);
  });

  it("a move shows where the block is now, and an empty block that keeps its former place as one that was moved, not removed (#543)", () => {
    const { block } = mount({
      blocks: [
        { id: "spot", type: "paragraph", content: [], suggestion: { ...suggested("remove"), suggestion: "s-move", moved: "b" } },
        para("a", "one"),
        para("b", "two", suggested("move", { from: "spot", previous: { blockType: "heading", attrs: { level: 1 } } })),
      ],
    });
    expect(marking(block("spot"))).toEqual(["moved", "s-move", "A block was here before a suggested move by Ada"]);
    expect(marking(block("b"))).toEqual(["move", "s-move", "Suggested move to here, was Heading 1, by Ada"]);
    expect(block("b").getAttribute("data-suggested-from")).toBe("was: Heading 1");
    expect(block("spot").textContent).toBe("");
  });

  it("follows the suggestion as it is made, rejected and undone, keeping the element", () => {
    const { editor, block } = mount({ blocks: [para("a", "one"), para("b", "two"), para("c", "three")] });
    const el = block("b");
    editor.run("setSuggesting", { on: true });
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "blocks", blockIds: ["b"] }, addToHistory: false });
    expect(editor.run("deleteSelection").ok).toBe(true);
    expect(block("b")).toBe(el);
    expect(el.getAttribute("data-suggested-change")).toBe("remove");
    const id = el.getAttribute("data-block-suggestion")!;

    expect(editor.run("rejectSuggestion", { suggestion: id }).ok).toBe(true);
    expect(block("b")).toBe(el);
    expect(marking(el)).toEqual([null, null, null]);

    expect(editor.run("undo").ok).toBe(true);
    expect(el.getAttribute("data-suggested-change")).toBe("remove");
  });

  it("does not touch marked blocks when another block is typed in", () => {
    const { editor, block } = mount({ blocks: [para("a", "one"), para("b", "two", suggested("remove"))] });
    const el = block("b");
    const writes: string[] = [];
    const setAttribute = el.setAttribute.bind(el);
    el.setAttribute = (name, value) => {
      writes.push(name);
      setAttribute(name, value);
    };
    editor.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 3, inlines: [{ text: "!" }] }], actor: ada });
    expect(block("a").textContent).toBe("one!");
    expect(writes.filter((name) => name !== "class")).toEqual([]);
  });

  it("keeps the marking when a type change draws a new element", () => {
    const { editor, block } = mount({ blocks: [para("a", "one", suggested("remove"))] });
    editor.apply({ ops: [{ type: "set_block", blockId: "a", blockType: "heading", attrs: { level: 2 } }], actor: ada });
    expect(block("a").tagName).toBe("H2");
    expect(block("a").getAttribute("data-suggested-change")).toBe("remove");
  });

  it("shows a value that is not a block suggestion as none", () => {
    // The engine refuses these, but a view can be handed blocks from anywhere.
    for (const suggestion of [{ kind: "glow", suggestion: "s1", author: ada }, { kind: "remove", suggestion: '"><script>', author: ada }, { kind: "set", suggestion: "s1", author: ada }, "remove"]) {
      const el = document.createElement("div");
      renderReadOnly(el).update([{ ...para("a", "one"), suggestion } as unknown as Block]);
      expect(marking(el.querySelector("[data-block-id]")!)).toEqual([null, null, null]);
    }
  });

  it("names a changed setting of the same type", () => {
    const { block } = mount({
      blocks: [
        { id: "l", type: "task_list", children: [{ id: "t", type: "task_item", attrs: { checked: true }, children: [para("tp", "do it")], suggestion: suggested("set", { previous: { blockType: "task_item", attrs: { checked: false } } }) }] },
        { id: "c", type: "code_block", attrs: { language: "ts" }, content: [{ text: "x" }], suggestion: suggested("set", { previous: { blockType: "code_block", attrs: { language: "js" } } }) },
      ],
    });
    expect(block("t").getAttribute("data-suggested-from")).toBe("was: unchecked");
    expect(block("c").getAttribute("data-suggested-from")).toBe("was: other settings");
  });

  it("names block types in words, whatever the type and attrs hold", () => {
    expect(blockTypeName("heading", { level: 3 })).toBe("Heading 3");
    expect(blockTypeName("heading", { level: "<b>" })).toBe("Heading");
    expect(blockTypeName("bullet_list")).toBe("Bulleted list");
    expect(blockTypeName("release_note")).toBe("Release note");
    expect(blockTypeName("constructor")).toBe("Constructor");
    expect(blockTypeName("_-_")).toBe("Block");
    expect(blockTypeName("x".repeat(100_000)).length).toBeLessThanOrEqual(41);
  });
});
