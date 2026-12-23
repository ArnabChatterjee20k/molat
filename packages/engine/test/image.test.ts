// An image's place in the column and its caption, and the command that sets a block's attrs one by one.
import { describe, expect, it } from "vitest";
import { createEditor, findBlockSuggestions, imageAlign, imageCaption, type Attrs, type Block, type Doc } from "../src/index.ts";

const picture = (attrs: Attrs = {}): Block => ({ id: "i", type: "image", attrs: { src: "a.png", ...attrs } });
const p = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
const editorWith = (block: Block) => createEditor({ doc: { blocks: [block, p("a")] }, selection: { kind: "blocks", blockIds: ["i"] }});
const attrsOf = (doc: Doc) => doc.blocks.find((block) => block.id === "i")?.attrs;

describe("imageAlign and imageCaption", () => {
  it("read a known place and a caption with text in it, and nothing else", () => {
    const given: (Attrs | undefined)[] = [{ align: "center" }, { align: "wide" }, { align: "constructor" }, { align: 3 }, {}, undefined];
    expect(given.map((attrs) => imageAlign(attrs))).toEqual(["center", undefined, undefined, undefined, undefined, undefined]);
    expect([{ caption: " Hills " }, { caption: "  " }, { caption: null }, { caption: 3 }, undefined].map((attrs) => imageCaption(attrs))).toEqual(["Hills", "", "", "", ""]);
  });
});

describe("setBlockAttrs", () => {
  it("sets the attrs given, keeps the others, and undoes in one step", () => {
    const editor = editorWith(picture({ alt: "A", align: "wide", later: { a: 1 } }));
    expect(editor.run("setBlockAttrs", { blockId: "i", attrs: { width: 200, height: 100 } }).ok).toBe(true);
    expect(attrsOf(editor.doc)).toEqual({ src: "a.png", alt: "A", align: "wide", later: { a: 1 }, width: 200, height: 100 });
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: ["i"] });
    editor.run("undo");
    expect(attrsOf(editor.doc)).toEqual({ src: "a.png", alt: "A", align: "wide", later: { a: 1 } });
  });

  it("takes an attr off with null, and changes nothing when the attrs are the same", () => {
    const editor = editorWith(picture({ caption: "Hills" }));
    const before = editor.doc;
    editor.run("setBlockAttrs", { blockId: "i", attrs: { caption: "Hills", align: null } });
    expect(editor.doc).toBe(before);
    editor.run("setBlockAttrs", { blockId: "i", attrs: { caption: null } });
    expect(attrsOf(editor.doc)).toEqual({ src: "a.png" });
  });

  it("refuses a block that isn't there, attrs that aren't an object, and values the type doesn't take", () => {
    const editor = editorWith(picture());
    const bad: unknown[] = [undefined, {}, { blockId: "gone", attrs: {} }, { blockId: 3, attrs: {} }, { blockId: "i" }, { blockId: "i", attrs: [] }, { blockId: "i", attrs: null },
      { blockId: "i", attrs: { align: "<b>" } }, { blockId: "i", attrs: { align: 1 } }, { blockId: "i", attrs: { caption: 1 } }, { blockId: "i", attrs: { width: -1 } }, { blockId: "i", attrs: { width: Infinity } }, { blockId: "i", attrs: { src: null } }];
    for (const args of bad) expect((editor.run as (name: string, args: unknown) => { ok: boolean })("setBlockAttrs", args).ok, JSON.stringify(args)).toBe(false);
    expect(attrsOf(editor.doc)).toEqual({ src: "a.png" });
  });

  it("refuses the name __proto__, which can't be passed on", () => {
    const editor = editorWith(picture());
    expect(editor.run("setBlockAttrs", { blockId: "i", attrs: JSON.parse(`{"__proto__":{"align":"right"}}`) as Attrs }).ok).toBe(false);
    expect(attrsOf(editor.doc)).toEqual({ src: "a.png" });
  });

  it("is a suggestion while suggesting, and turning it down brings the image back", () => {
    const editor = editorWith(picture());
    editor.run("setSuggesting", { on: true });
    expect(editor.run("setBlockAttrs", { blockId: "i", attrs: { align: "right" } }).ok).toBe(true);
    const [suggestion] = findBlockSuggestions(editor.doc);
    expect(suggestion).toBeDefined();
    expect(editor.run("rejectSuggestion", { suggestion: suggestion!.suggestion }).ok).toBe(true);
    expect(attrsOf(editor.doc)).toEqual({ src: "a.png" });
  });
});
