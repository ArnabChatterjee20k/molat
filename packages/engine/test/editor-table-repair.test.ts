// editor.repairTables() (#668): hidden cells' text becomes reachable, as a system change undo leaves
// alone, made only when a table needs it. When a binding calls it is tested in packages/sync.
import { describe, expect, it } from "vitest";
import { createEditor, findBlock, tableGrid } from "../src/index.ts";
import type { Block, EditorChange } from "../src/index.ts";
import { anchoredTable, docWith } from "./table-doc.ts";

const peer = { kind: "user", id: "peer" } as const;
const repairer = { kind: "system", id: "table-repair" };

function cell(id: string, column: string, text: string): Block {
  return { id, type: "table_cell", attrs: { column }, children: [{ id: `p${id}`, type: "paragraph", content: text ? [{ text }] : [] }] };
}

/** Whether table t shows the cell (its text can be reached), rather than holding it hidden. */
function isShown(doc: Parameters<typeof findBlock>[0], cellId: string): boolean {
  const grid = tableGrid(findBlock(doc, "t")!);
  return grid.ok && grid.value.placeOfCell(cellId) !== undefined;
}

/** A 2 × 2 table with a peer's row whose cell f names a column that is gone. */
function editorWithHiddenCell() {
  const editor = createEditor({ doc: docWith(anchoredTable([["a", "b"], ["c", "d"]])) });
  const row: Block = { id: "tr2", type: "table_row", children: [cell("e", "c0", "e"), cell("f", "gone", "typed by the peer")] };
  expect(editor.applyRemote({ ops: [{ type: "insert_block", parentId: "t", index: 4, block: row }], actor: peer }).ok).toBe(true);
  const heard: EditorChange[] = [];
  editor.subscribe((change) => heard.push(change));
  return { editor, heard };
}

describe("editor.repairTables", () => {
  it("shows a hidden cell as a system change, which undo leaves alone", () => {
    const { editor, heard } = editorWithHiddenCell();
    // Creating the editor and applying a peer's change repair nothing: the doc stays the shared one.
    expect(isShown(editor.doc, "f")).toBe(false);
    expect(editor.repairTables().ok).toBe(true);
    expect(isShown(editor.doc, "f")).toBe(true);
    // f gets a column of its own; the slot it left in column c1 is a gap for a person to fill.
    const grid = tableGrid(findBlock(editor.doc, "t")!);
    expect(grid.ok && grid.value.problems).toEqual([{ kind: "gap", row: 2, column: 1 }]);
    expect(heard.map((change) => change.actor)).toEqual([repairer]);
    expect(heard[0]!.transaction.addToHistory).toBe(false);
    expect(editor.run("undo").ok).toBe(false);
    expect(isShown(editor.doc, "f")).toBe(true);
  });

  it("changes nothing and tells no listener when no table needs it", () => {
    const { editor, heard } = editorWithHiddenCell();
    editor.repairTables();
    const repaired = editor.doc;
    expect(editor.repairTables().ok).toBe(true);
    expect(editor.doc).toBe(repaired);
    expect(heard.length).toBe(1);
  });

  it("keeps the local user's undo history: undo still undoes the user's own edit", () => {
    const { editor } = editorWithHiddenCell();
    expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "above", offset: 0, inlines: [{ text: "mine " }] }], actor: editor.actor }).ok).toBe(true);
    editor.repairTables();
    expect(editor.run("undo").ok).toBe(true);
    expect(findBlock(editor.doc, "above")!.content).toEqual([{ text: "above" }]);
    expect(isShown(editor.doc, "f")).toBe(true);
  });
});
