// Edits of every kind that suggestion mode can note, for the tests of the exports: with all suggestions rejected an
// export is that of the document before the edit, with all accepted that of the document after the edit made directly.
import { createEditor } from "@molat/engine";
import type { Block, Doc, Editor, Operation } from "@molat/engine";

const actor = { kind: "user", id: "ann" } as const;
const text = (id: string): Block => ({ id, type: "paragraph", content: [{ text: `Text of ${id}.` }] });
const cell = (id: string, column: string): Block => ({ id, type: "table_cell", attrs: { column }, children: [text(`${id}-p`)] });

/** A document with text, a heading, a quote, a list and a table. */
export const plainDoc: Doc = {
  blocks: [
    { id: "h", type: "heading", attrs: { level: 1 }, content: [{ text: "Title" }] },
    text("a"),
    text("b"),
    { id: "q", type: "blockquote", children: [text("q1"), text("q2")] },
    { id: "l", type: "bullet_list", children: ["i1", "i2"].map((id) => ({ id, type: "list_item", children: [text(`${id}-p`)] })) },
    { id: "t", type: "table", children: [{ id: "c1", type: "table_column" }, { id: "c2", type: "table_column" }, { id: "r1", type: "table_row", attrs: { header: true }, children: [cell("x1", "c1"), cell("x2", "c2")] }, { id: "r2", type: "table_row", children: [cell("y1", "c1"), cell("y2", "c2")] }] },
    text("c"),
    text("d"),
  ],
};

const select = (editor: Editor, from: string, to = from, start = 0, end = start): void => {
  succeed(editor.apply({ ops: [], actor, selectionAfter: { kind: "text", anchor: { blockId: from, offset: start }, head: { blockId: to, offset: end } } }));
};
const run = (editor: Editor, name: string, args: Record<string, unknown> = {}): void => succeed((editor.run as (name: string, args: Record<string, unknown>) => { ok: boolean })(name, args));
const apply = (editor: Editor, ...ops: Operation[]): void => succeed(editor.apply({ ops, actor }));

function succeed(result: { ok: boolean }): void {
  if (!result.ok) throw new Error(JSON.stringify(result));
}

const edits: Readonly<Record<string, (editor: Editor) => void>> = {
  "new and removed text": (editor) => {
    apply(editor, { type: "insert_inline", blockId: "a", offset: 5, inlines: [{ text: "new " }] });
    apply(editor, { type: "remove_inline", blockId: "b", offset: 0, length: 5 });
  },
  "a new block": (editor) => apply(editor, { type: "insert_block", parentId: null, index: 2, block: { id: "new", type: "paragraph", content: [{ text: "A new line." }] } }),
  "a split": (editor) => {
    select(editor, "a", "a", 4);
    run(editor, "splitBlock");
  },
  "a line split twice, with text typed": (editor) => {
    select(editor, "a", "a", 4);
    run(editor, "splitBlock");
    run(editor, "insertText", { text: "typed" });
    run(editor, "splitBlock");
  },
  "a join": (editor) => {
    select(editor, "b");
    run(editor, "joinBackward");
  },
  "a type change": (editor) => {
    select(editor, "b");
    run(editor, "setBlockType", { type: "heading", attrs: { level: 2 } });
  },
  "a removed block": (editor) => apply(editor, { type: "remove_block", blockId: "b" }),
  "a removed table": (editor) => apply(editor, { type: "remove_block", blockId: "t" }),
  "text removed across blocks": (editor) => {
    select(editor, "a", "b", 5, 5);
    run(editor, "deleteSelection");
  },
  "a move": (editor) => apply(editor, { type: "move_block", blockId: "a", parentId: null, index: 6 }),
  "a move out of a quote": (editor) => apply(editor, { type: "move_block", blockId: "q1", parentId: null, index: 7 }),
  "a new quote": (editor) => {
    select(editor, "a", "b");
    run(editor, "toggleContainer", { type: "blockquote" });
  },
  "a new list": (editor) => {
    select(editor, "a", "b");
    run(editor, "toggleList", { type: "bullet_list" });
  },
};

function made(edit: (editor: Editor) => void, isSuggested: boolean): Doc {
  const editor = createEditor({ doc: plainDoc, actor });
  if (isSuggested) run(editor, "setSuggesting", { on: true });
  edit(editor);
  return editor.doc;
}

/** Each edit's name, the document with it suggested, and the document with it made directly. */
export const suggestedEdits: readonly (readonly [name: string, suggested: Doc, direct: Doc])[] = Object.entries(edits).map(([name, edit]) => [name, made(edit, true), made(edit, false)]);
