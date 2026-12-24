// A streamed table's cells name the columns of that table, though every block of an answer gets a new id.
import { createEditor, defaultSchema, findBlockSuggestions, isTableCellType, tableGrid } from "@molat/engine";
import type { Actor, Block, Doc, Editor } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { fromMarkdown, startStreamSession, toMarkdown } from "../src/index.ts";

const agent: Actor = { kind: "agent", id: "writer", model: "demo", runId: "run-1" };
const cell = (id: string, attrs: NonNullable<Block["attrs"]>): Block => ({ id, type: "table_cell", attrs, children: [{ id: `${id}-p`, type: "paragraph", content: [{ text: id }] }] });
const pipe = "| Task | Owner |\n| :--- | ---: |\n| Draft | Ana |\n| Review | Ben |";
const spans = '<table><colgroup><col width="120"><col width="80"><col></colgroup><tr><th>A</th><th colspan="2">B</th></tr><tr><td rowspan="2">1</td><td>2</td><td>3</td></tr><tr><td>4</td><td>5</td></tr></table>';
const missing = "<table><tr><td>1</td><td>2</td><td>3</td></tr><tr><td>4</td></tr></table>";
// Its ids are those of blocks in the document, and its cells name their column by them.
const named = toMarkdown({
  blocks: [{
    id: "t", type: "table",
    children: [
      { id: "p1", type: "table_column", attrs: { width: 90 } },
      { id: "p2", type: "table_column" },
      { id: "r", type: "table_row", children: [cell("c1", { column: "p1", rowspan: 2 }), cell("c2", { column: "p2" })] },
      { id: "r2", type: "table_row", children: [cell("c3", { column: "p2" })] },
    ],
  }],
}, { ids: true });
const answers: Readonly<Record<string, string>> = {
  "a pipe table with alignment": pipe,
  "merged cells and widths": spans,
  "missing cells": missing,
  "two tables": `${pipe}\n\nThen:\n\n| X | Y | Z |\n| --- | --- | --- |\n| 1 | 2 | 3 |`,
  "a table in a quote": pipe.replace(/^/gm, "> "),
  "a table in a list item": `- Plan\n\n${pipe.replace(/^/gm, "  ")}\n- Next`,
  "a header column": "<table><tr><th>A</th><td>1</td></tr><tr><th>B</th><td>2</td></tr></table>",
  "a table whose columns have ids used in the document": named,
};

function tablesIn(doc: Doc): Block[] {
  const found: Block[] = [];
  const stack = [...doc.blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.type === "table") found.push(block);
    stack.push(...(block.children ?? []));
  }
  return found;
}

const newEditor = (): Editor => createEditor({ doc: { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "Before" }] }, { id: "p2", type: "paragraph", content: [{ text: "After" }] }] } });

function read(markdown: string): Doc {
  const doc = fromMarkdown(markdown, defaultSchema.spec);
  if (!doc.ok) throw new Error(doc.error.message);
  return doc.value;
}

/** Every table well-formed, and each cell in a column of its own table. */
function expectWholeTables(editor: Editor): void {
  for (const table of tablesIn(editor.doc)) {
    const grid = tableGrid(table);
    if (!grid.ok) throw new Error(grid.error.message);
    expect(grid.value.problems).toEqual([]);
    const columns = grid.value.columns.map((column) => column.id);
    for (const row of grid.value.rows) for (const cell of row.children ?? []) if (isTableCellType(cell.type)) expect(columns).toContain(cell.attrs?.column);
  }
  const before = editor.doc;
  expect(editor.repairTables().ok).toBe(true);
  expect(editor.doc).toBe(before);
}

describe.each(Object.entries(answers))("%s", (_name, answer) => {
  test.each([1, 7, 10_000])("streamed %i characters at a time needs no repair at any moment, and reads as the same Markdown", (size) => {
    const editor = newEditor();
    const session = startStreamSession({ controller: editor, schema: editor.schema.spec, at: { after: "p1" } });
    if (!session.ok) throw new Error(session.error.message);
    for (let from = 0; from < answer.length; from += size) {
      expect(session.value.push(answer.slice(from, from + size)).ok).toBe(true);
      expectWholeTables(editor);
    }
    expect(session.value.finish().ok).toBe(true);
    expectWholeTables(editor);
    expect(tablesIn(editor.doc)).toHaveLength(tablesIn(read(answer)).length);
    const plain = { ids: false } as const;
    expect(toMarkdown({ blocks: editor.doc.blocks.slice(1, -1) }, plain)).toBe(toMarkdown(read(answer), plain));
    editor.run("undo");
    expect(editor.doc.blocks.map((block) => block.id)).toEqual(["p1", "p2"]);
  });

  test("streamed as a suggestion needs no repair, and rejecting it leaves nothing", () => {
    const editor = newEditor();
    const session = startStreamSession({ controller: editor, schema: editor.schema.spec, at: { after: "p1" }, actor: agent, asSuggestion: { author: agent } });
    if (!session.ok) throw new Error(session.error.message);
    session.value.push(answer);
    session.value.finish();
    expect(tablesIn(editor.doc).length).toBeGreaterThan(0);
    expectWholeTables(editor);
    for (const suggestion of new Set(findBlockSuggestions(editor.doc).map((one) => one.suggestion))) expect(editor.run("rejectSuggestion", { suggestion }).ok).toBe(true);
    expect(editor.doc.blocks.map((block) => block.id)).toEqual(["p1", "p2"]);
  });
});
