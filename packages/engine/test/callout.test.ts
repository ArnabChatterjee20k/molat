import { describe, expect, it } from "vitest";
import { calloutTone, createEditor, defaultSchema, findBlock } from "../src/index.ts";
import type { Block, Doc, Selection } from "../src/index.ts";

const p = (id: string, text = id): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
const callout = (id: string, children: Block[], tone?: string): Block => ({ id, type: "callout", ...(tone === undefined ? {} : { attrs: { tone } }), children });
const caret = (blockId: string, offset = 0): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });
/** The document as nested text: `callout:tip(a b) c`. */
const outline = (blocks: readonly Block[]): string =>
  blocks.map((b) => (b.children ? `${b.type}${b.attrs?.tone ? `:${String(b.attrs.tone)}` : ""}(${outline(b.children)})` : (b.content ?? []).map((i) => ("text" in i ? i.text : "")).join("") || "-")).join(" ");
const editorWith = (blocks: Block[], selection: Selection) => createEditor({ doc: { blocks }, selection });

describe("callout", () => {
  it("wraps the selected blocks, and undoes in one step", () => {
    const editor = editorWith([p("a"), p("b"), p("c")], { kind: "text", anchor: { blockId: "a", offset: 0 }, head: { blockId: "b", offset: 1 } });
    expect(editor.run("toggleContainer", { type: "callout" }).ok).toBe(true);
    expect(outline(editor.doc.blocks)).toBe("callout(a b) c");
    expect(editor.isActive("callout", { tone: "note" })).toBe(true);
    editor.run("undo");
    expect(outline(editor.doc.blocks)).toBe("a b c");
  });

  it("changes the tone of the callout the caret is in, then takes the text out when it has that tone", () => {
    const editor = editorWith([callout("k", [p("a"), p("b")])], caret("a"));
    expect(editor.run("toggleContainer", { type: "callout", attrs: { tone: "warning" } }).ok).toBe(true);
    expect(outline(editor.doc.blocks)).toBe("callout:warning(a b)");
    expect(editor.isActive("callout", { tone: "warning" })).toBe(true);
    editor.run("toggleContainer", { type: "callout", attrs: { tone: "warning" } });
    expect(outline(editor.doc.blocks)).toBe("a callout:warning(b)");
  });

  it("acts on the callout given by id, whatever is selected", () => {
    const blocks = [callout("outer", [p("a"), callout("inner", [p("b"), p("c")], "tip")]), p("d")];
    const editor = editorWith(blocks, caret("d"));
    editor.run("toggleContainer", { type: "callout", containerId: "outer", attrs: { tone: "caution" } });
    expect(outline(editor.doc.blocks)).toBe("callout:caution(a callout:tip(b c)) d");
    // Asking for the tone it has changes nothing.
    editor.run("toggleContainer", { type: "callout", containerId: "outer", attrs: { tone: "caution" } });
    expect(outline(editor.doc.blocks)).toBe("callout:caution(a callout:tip(b c)) d");
    editor.run("toggleContainer", { type: "callout", containerId: "inner" });
    expect(outline(editor.doc.blocks)).toBe("callout:caution(a b c) d");
    editor.run("undo");
    expect(outline(editor.doc.blocks)).toBe("callout:caution(a callout:tip(b c)) d");
  });

  it("refuses a container id that isn't that type, attrs that aren't an object, and a tone that isn't a name", () => {
    const editor = editorWith([callout("k", [p("a")])], caret("a"));
    for (const args of [{ containerId: "a" }, { containerId: "gone" }, { containerId: 3 }, { attrs: [] }, { attrs: "tip" }, { attrs: null }, { attrs: { tone: 1 } }, { attrs: { tone: "<b>" } }, { attrs: { tone: "x".repeat(100) } }]) {
      const result = editor.run("toggleContainer", { type: "callout", ...args });
      expect(result.ok, JSON.stringify(args)).toBe(false);
    }
    expect(outline(editor.doc.blocks)).toBe("callout(a)");
  });

  it("Enter on an empty last line leaves it, and Backspace at its start takes the line out", () => {
    const editor = editorWith([callout("k", [p("a"), p("b", "")], "tip")], caret("b"));
    editor.run("splitBlock");
    expect(outline(editor.doc.blocks)).toBe("callout:tip(a) -");
    const second = editorWith([callout("k", [p("a"), p("b")], "tip")], caret("a"));
    second.run("deleteBackward");
    expect(outline(second.doc.blocks)).toBe("a callout:tip(b)");
  });

  it("holds lists and code, and goes in a list item and a table cell", () => {
    const { blocks } = defaultSchema.spec;
    for (const holder of ["blockquote", "list_item", "task_item", "table_cell", "table_header", "callout"]) expect(blocks[holder]!.children, holder).toContain("callout");
    for (const held of ["bullet_list", "code_block", "image", "table"]) expect(blocks.callout!.children).toContain(held);
  });

  it("keeps a tone from a newer version, and shows it as a note", () => {
    const doc: Doc = { blocks: [callout("k", [p("a")], "danger")] };
    const editor = createEditor({ doc });
    expect(editor.doc).toEqual(doc);
    expect(calloutTone(findBlock(editor.doc, "k")!.attrs)).toBe("note");
    expect(calloutTone({ tone: "constructor" })).toBe("note");
    expect(calloutTone(undefined)).toBe("note");
    expect(calloutTone({ tone: "tip" })).toBe("tip");
  });

  it("while suggesting, a callout and a tone are suggestions that can be taken back", () => {
    const editor = editorWith([p("a"), callout("k", [p("b")])], caret("a"));
    editor.run("setSuggesting", { on: true });
    const before = editor.doc;
    expect(editor.run("toggleContainer", { type: "callout", containerId: "k", attrs: { tone: "tip" } }).ok).toBe(true);
    expect(findBlock(editor.doc, "k")!.suggestion?.kind).toBe("set");
    const { suggestion } = findBlock(editor.doc, "k")!.suggestion!;
    expect(editor.run("rejectSuggestion", { suggestion }).ok).toBe(true);
    expect(editor.doc).toEqual(before);
  });

  it("while suggesting, one whose blocks are all suggested to leave can't be removed or restyled again", () => {
    const editor = editorWith([callout("k", [p("a")])], caret("a"));
    editor.run("setSuggesting", { on: true });
    expect(editor.run("toggleContainer", { type: "callout", containerId: "k" }).ok).toBe(true);
    const before = editor.doc;
    for (const args of [{ type: "callout", containerId: "k" }, { type: "callout", containerId: "k", attrs: { tone: "tip" } }]) {
      expect(editor.can("toggleContainer", args)).toBe(false);
      const result = editor.run("toggleContainer", args);
      expect(!result.ok && result.error.code).toBe("command_not_applicable");
    }
    expect(editor.doc).toBe(before);
  });
});
