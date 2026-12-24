import { describe, expect, it } from "vitest";
import { createEditor, wholeDocSelection } from "../src/index.ts";
import type { Attrs, Block, Editor, Selection } from "../src/index.ts";

// Deleting everything starts over with a plain line: the next letter's first line is no title.

const text = (id: string, type: string, value: string, attrs?: Attrs): Block => ({ id, type, ...(attrs ? { attrs } : {}), content: value === "" ? [] : [{ text: value }] });
const title = text("t", "heading", "Dear Sam", { level: 1 });
const body = text("b", "paragraph", "Thanks for the book.");
const list: Block = { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [text("x", "paragraph", "one")] }, { id: "j", type: "list_item", children: [text("y", "paragraph", "two")] }] };
const table: Block = { id: "tb", type: "table", children: [{ id: "r", type: "table_row", children: [{ id: "cl", type: "table_cell", children: [text("c", "paragraph", "cell")] }] }] };
const divider: Block = { id: "d", type: "horizontal_rule" };
const empty = (id: string) => [{ id, type: "paragraph", content: [] }];

function open(blocks: readonly Block[], selection?: Selection): Editor {
  const editor = createEditor({ doc: { blocks }, actor: { kind: "user", id: "ann" } });
  editor.apply({ ops: [], actor: editor.actor, selectionAfter: selection ?? wholeDocSelection(editor.doc) });
  return editor;
}
/** The blocks, with attrs left out when there are none. */
const shown = (editor: Editor) => editor.doc.blocks.map(({ attrs, ...block }) => (attrs && Object.keys(attrs).length > 0 ? { ...block, attrs } : block));
const run = (editor: Editor, command: "deleteBackward" | "deleteForward" | "deleteSelection" | "undo" | "redo") => expect(editor.run(command).ok).toBe(true);

describe("deleting a whole document", () => {
  it.each(["deleteBackward", "deleteForward", "deleteSelection"] as const)("leaves an empty paragraph with the caret in it, in one undo step (%s)", (command) => {
    const editor = open([title, body]);
    run(editor, command);
    expect(shown(editor)).toEqual(empty("t"));
    expect(editor.selection).toEqual({ kind: "text", anchor: { blockId: "t", offset: 0 }, head: { blockId: "t", offset: 0 } });
    run(editor, "undo");
    expect(editor.doc.blocks).toEqual([title, body]);
    expect(editor.can("undo")).toBe(false);
    run(editor, "redo");
    expect(shown(editor)).toEqual(empty("t"));
  });

  it.each<[string, Block[], string]>([
    ["a title and a list", [title, list], "t"],
    ["a title, a divider and text", [title, divider, body], "t"],
    ["an empty title and text", [text("t", "heading", "", { level: 1 }), body], "t"],
    ["a code block and text", [text("k", "code_block", "let a;"), body], "k"],
  ])("leaves an empty paragraph from %s, and undo brings all of it back", (_, blocks, left) => {
    const editor = open(blocks);
    run(editor, "deleteBackward");
    expect(shown(editor)).toEqual(empty(left));
    run(editor, "undo");
    expect(editor.doc.blocks).toEqual(blocks);
  });

  it.each([false, true])("leaves an empty item from a list (suggesting: %s)", (on) => {
    const editor = open([list, body]);
    expect(editor.run("setSuggesting", { on }).ok).toBe(true);
    run(editor, "deleteBackward");
    if (on) expect(editor.run("acceptSuggestion", { suggestion: /"suggestion":"([^"]+)"/.exec(JSON.stringify(editor.doc))![1]! }).ok).toBe(true);
    expect(editor.doc.blocks).toEqual([{ ...list, children: [{ id: "i", type: "list_item", children: empty("x") }] }]);
  });

  it("leaves a heading that is emptied by itself a heading", () => {
    const alone = open([title]);
    run(alone, "deleteBackward");
    expect(shown(alone)).toEqual([{ ...title, content: [] }]);
    const above = open([title, body], { kind: "text", anchor: { blockId: "t", offset: 0 }, head: { blockId: "t", offset: 8 } });
    run(above, "deleteBackward");
    expect(shown(above)).toEqual([{ ...title, content: [] }, body]);
  });

  it("leaves the title's look when some of it stays, or when text is typed over everything", () => {
    const part = open([title, body], { kind: "text", anchor: { blockId: "t", offset: 4 }, head: { blockId: "b", offset: 20 } });
    run(part, "deleteBackward");
    expect(shown(part)).toEqual([{ ...title, content: [{ text: "Dear" }] }]);
    const typed = open([title, body]);
    expect(typed.run("insertText", { text: "Hi" }).ok).toBe(true);
    expect(shown(typed)).toEqual([{ ...title, content: [{ text: "Hi" }] }]);
  });

  it("keeps a table the selection starts in", () => {
    const editor = open([table, body], { kind: "text", anchor: { blockId: "c", offset: 0 }, head: { blockId: "b", offset: 20 } });
    run(editor, "deleteBackward");
    expect(editor.doc.blocks[0]!.type).toBe("table");
  });
});

describe("while suggesting", () => {
  const suggest = (blocks: readonly Block[]): Editor => {
    const editor = open(blocks);
    expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
    run(editor, "deleteBackward");
    return editor;
  };

  it("is one suggestion: accepted it leaves an empty paragraph, rejected all is as it was", () => {
    const accepted = suggest([title, body]);
    const suggestion = accepted.doc.blocks[0]!.suggestion!.suggestion;
    expect(accepted.run("acceptSuggestion", { suggestion }).ok).toBe(true);
    expect(shown(accepted)).toEqual(empty("t"));
    const rejected = suggest([title, body]);
    expect(rejected.run("rejectSuggestion", { suggestion: rejected.doc.blocks[0]!.suggestion!.suggestion }).ok).toBe(true);
    expect(rejected.doc.blocks).toEqual([title, body]);
  });

  it("is one undo step", () => {
    const editor = suggest([title, body]);
    run(editor, "undo");
    expect(editor.doc.blocks).toEqual([title, body]);
  });

  it("doesn't refuse when someone else suggested another type for the title", () => {
    const suggested: Block = { ...title, attrs: { level: 2 }, suggestion: { suggestion: "s1", kind: "set", author: { kind: "user", id: "ben" }, previous: { blockType: "heading", attrs: { level: 1 } } } };
    const editor = suggest([suggested, body]);
    expect(editor.doc.blocks[0]).toMatchObject({ type: "heading", suggestion: { suggestion: "s1" } });
  });
});
