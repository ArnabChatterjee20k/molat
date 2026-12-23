import { describe, expect, it } from "vitest";
import { createEditor, partsOfToggle, withSuggestionsResolved } from "../src/index.ts";
import type { Block, Selection } from "../src/index.ts";

const p = (id: string, text = id): Block => ({ id, type: "paragraph", content: text === "" ? [] : [{ text }] });
const toggle = (id: string, ...children: Block[]): Block => ({ id, type: "toggle", children });
const caret = (blockId: string, offset = 0): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId, offset } });
/** The document as nested text: `toggle(title body) after`. */
const outline = (blocks: readonly Block[]): string =>
  blocks.map((b) => (b.children ? `${b.type}(${outline(b.children)})` : `${b.type === "heading" ? "#" : ""}${(b.content ?? []).map((i) => ("text" in i ? i.text : "")).join("") || "-"}`)).join(" ");
const after = (blocks: Block[], selection: Selection, ...commands: [string, Record<string, unknown>?][]) => {
  const editor = createEditor({ doc: { blocks }, selection });
  for (const [command, args] of commands) expect(editor.run(command, args).ok, command).toBe(true);
  const result = outline(editor.doc.blocks);
  for (let i = 0; i < commands.length; i++) editor.run("undo");
  expect(outline(editor.doc.blocks), "undone").toBe(outline(blocks));
  return result;
};
const wrap: [string, Record<string, unknown>] = ["toggleContainer", { type: "toggle", nests: true }];

describe("toggle", () => {
  it("makes the block the caret is in the title, also inside another toggle", () => {
    expect(after([p("a"), p("b")], caret("a", 1), wrap)).toBe("toggle(a) b");
    expect(after([toggle("t", p("a"), p("b"))], caret("b"), wrap)).toBe("toggle(a toggle(b))");
    expect(after([toggle("t", p("a"), p("b"))], caret("a"), wrap)).toBe("toggle(toggle(a) b)");
  });

  it("keeps the toggles among the blocks it takes in", () => {
    const range: Selection = { kind: "text", anchor: { blockId: "a", offset: 0 }, head: { blockId: "c", offset: 1 } };
    expect(after([p("a"), toggle("t", p("b"), p("c"))], range, ["toggleContainer", { type: "toggle" }])).toBe("toggle(a toggle(b c))");
  });

  it("Enter at the end of the title starts the text under it, as text", () => {
    expect(after([toggle("t", { ...p("a"), type: "heading", attrs: { level: 2 } }, p("b"))], caret("a", 1), ["splitBlock"])).toBe("toggle(#a - b)");
  });

  it("Enter at the start of the title opens a line above the toggle", () => {
    expect(after([toggle("t", p("a"), p("b"))], caret("a"), ["splitBlock"])).toBe("- toggle(a b)");
    expect(after([toggle("t", p("a"), p("b"))], caret("b"), ["splitBlock"])).toBe("toggle(a - b)");
  });

  it("Enter on an empty last line leaves it", () => {
    expect(after([toggle("t", p("a"), p("b", ""))], caret("b"), ["splitBlock"])).toBe("toggle(a) -");
    expect(after([toggle("t", p("a", ""))], caret("a"), ["splitBlock"])).toBe("-");
  });

  it("Backspace at the start of the title takes everything out", () => {
    expect(after([p("x"), toggle("t", p("a"), p("b"), toggle("u", p("c"), p("d")))], caret("a"), ["deleteBackward"])).toBe("x a b toggle(c d)");
    expect(after([toggle("t", p("a"), p("b"))], caret("b"), ["deleteBackward"])).toBe("toggle(ab)");
  });

  it("while suggesting, taking everything out can be rejected", () => {
    const editor = createEditor({ doc: { blocks: [toggle("t", p("a"), p("b"))] }, selection: caret("a") });
    editor.run("setSuggesting", { on: true });
    expect(editor.run("deleteBackward").ok).toBe(true);
    expect(outline(withSuggestionsResolved(editor.doc, "original").blocks)).toBe("toggle(a b)");
    expect(outline(withSuggestionsResolved(editor.doc, "accepted").blocks)).toBe("a b");
  });

  it("Delete before one never makes what is under its title the title", () => {
    const t = toggle("t", p("a"), p("b"));
    expect(after([p("x"), t], caret("x", 1), ["deleteForward"])).toBe("x a b");
    expect(after([p("x", ""), t], caret("x"), ["deleteForward"])).toBe("toggle(a b)");
    expect(after([p("x"), toggle("o", t, p("c"))], caret("x", 1), ["deleteForward"])).toBe("x toggle(a b) c");
    // Within one, Delete joins lines as anywhere.
    expect(after([t], caret("a", 1), ["deleteForward"])).toBe("toggle(ab)");
  });

  it("while suggesting, Backspace in one that everything is suggested to leave does nothing", () => {
    const editor = createEditor({ doc: { blocks: [toggle("t", p("a"), p("b"))] }, selection: caret("a") });
    editor.run("setSuggesting", { on: true });
    editor.run("deleteBackward");
    const left = editor.doc.blocks.flatMap((block) => (block.type === "toggle" ? block.children! : []))[0]!;
    const doc = editor.doc;
    editor.apply({ ops: [], actor: { kind: "user", id: "me" }, addToHistory: false, selectionAfter: caret(left.id) });
    expect(editor.run("deleteBackward")).toMatchObject({ ok: false, error: { code: "command_not_applicable" } });
    expect(editor.doc).toBe(doc);
  });

  it("has its first block as the title, whatever it is", () => {
    expect(partsOfToggle(toggle("t", p("a"), p("b"))).title?.id).toBe("a");
    expect(partsOfToggle(toggle("t"))).toEqual({ title: undefined, body: [] });
  });
});
