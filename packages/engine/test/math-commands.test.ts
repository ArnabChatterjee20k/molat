import { describe, expect, it } from "vitest";
import { createEditor, findBlock } from "../src/index.ts";
import type { Doc, Inline, Mark } from "../src/index.ts";

const math = (tex: string, marks?: readonly Mark[]): Inline => ({ type: "math", attrs: { tex }, ...(marks ? { marks } : {}) });
const doc = (...content: Inline[]): Doc => ({ blocks: [{ id: "p", type: "paragraph", content }] });
const selected = (from: number, to: number) => ({ kind: "text", anchor: { blockId: "p", offset: from }, head: { blockId: "p", offset: to } }) as const;

describe("math in the default schema", () => {
  it("is inserted in a line and on a line of its own, each in one undo step", () => {
    const editor = createEditor({ doc: doc({ text: "ab" }), selection: selected(1, 1) });
    expect(editor.run("insertAtom", { type: "math", attrs: { tex: "x^2" } }).ok).toBe(true);
    expect(findBlock(editor.doc, "p")!.content).toEqual([{ text: "a" }, math("x^2"), { text: "b" }]);
    expect(editor.run("insertAtom", { type: "math_block", attrs: { tex: "y" } }).ok).toBe(true);
    expect(editor.doc.blocks[1]).toMatchObject({ type: "math_block", attrs: { tex: "y" } });
    editor.run("undo");
    expect(editor.doc.blocks).toHaveLength(1);
    editor.run("undo");
    expect(editor.doc).toEqual(doc({ text: "ab" }));
  });

  it("needs its TeX", () => {
    const editor = createEditor({ doc: doc({ text: "ab" }), selection: selected(1, 1) });
    expect(editor.run("insertAtom", { type: "math" }).ok).toBe(false);
    expect(editor.run("insertAtom", { type: "math_block", attrs: { tex: 3 } }).ok).toBe(false);
  });

  it("keeps the marks of the formula it replaces, and takes none that belong to a suggestion", () => {
    const bold = { type: "bold" } as const;
    const editor = createEditor({ doc: doc({ text: "a" }, math("x", [bold]), { text: "b" }), selection: selected(1, 2) });
    editor.run("insertAtom", { type: "math", attrs: { tex: "y" } });
    expect(findBlock(editor.doc, "p")!.content).toEqual([{ text: "a" }, math("y", [bold]), { text: "b" }]);
    editor.run("undo");
    expect(findBlock(editor.doc, "p")!.content![1]).toEqual(math("x", [bold]));
  });
});

describe("setBlockAttrs", () => {
  const withBlock: Doc = { blocks: [{ id: "m", type: "math_block", attrs: { tex: "x" } }, { id: "p", type: "paragraph", content: [] }] };

  it("changes the attrs it is given in one undo step and leaves the selection", () => {
    const editor = createEditor({ doc: withBlock, selection: selected(0, 0) });
    expect(editor.run("setBlockAttrs", { blockId: "m", attrs: { tex: "y" } }).ok).toBe(true);
    expect(findBlock(editor.doc, "m")!.attrs).toEqual({ tex: "y" });
    expect(editor.selection).toEqual(selected(0, 0));
    editor.run("undo");
    expect(editor.doc).toEqual(withBlock);
  });

  it("is refused for a block that isn't there or attrs that don't fit", () => {
    const editor = createEditor({ doc: withBlock });
    expect(editor.run("setBlockAttrs", { blockId: "gone", attrs: {} }).ok).toBe(false);
    expect(editor.run("setBlockAttrs", { blockId: "m", attrs: { tex: null } }).ok).toBe(false);
    expect(editor.doc).toEqual(withBlock);
  });
});
