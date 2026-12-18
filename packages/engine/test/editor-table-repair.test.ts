// The editor repairs tables after a peer's change and on load (#668): hidden cells' text becomes
// reachable, as a system change undo leaves alone, written only when a table needs it.
import { describe, expect, it } from "vitest";
import { createEditor, findBlock, tableGrid } from "../src/index.ts";
import type { Block, EditorChange } from "../src/index.ts";
import { anchoredTable, docWith, expectWellFormed } from "./table-doc.ts";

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

describe("the editor repairs tables after a peer's change", () => {
  it("a peer's row whose cell names a deleted column: the cell is shown, as a system change undo leaves alone", () => {
    const editor = createEditor({ doc: docWith(anchoredTable([["a", "b"], ["c", "d"]])) });
    const heard: EditorChange[] = [];
    editor.subscribe((change) => heard.push(change));
    // The peer inserted a row with text in column c1 while this replica deleted that column.
    const row: Block = { id: "tr2", type: "table_row", children: [cell("e", "c0", "e"), cell("f", "gone", "typed by the peer")] };
    const result = editor.applyRemote({ ops: [{ type: "insert_block", parentId: "t", index: 4, block: row }], actor: peer });
    expect(result.ok).toBe(true);
    expect(isShown(editor.doc, "f")).toBe(true);
    // f gets a column of its own; the slot it left in column c1 is a gap for a person to fill.
    const grid = tableGrid(findBlock(editor.doc, "t")!);
    expect(grid.ok && grid.value.problems).toEqual([{ kind: "gap", row: 2, column: 1 }]);
    expect(heard.map((change) => change.actor)).toEqual([peer, repairer]);
    expect(heard[1]!.transaction.addToHistory).toBe(false);
    expect(editor.run("undo").ok).toBe(false);
    expect(isShown(editor.doc, "f")).toBe(true);
  });

  it("writes nothing when no table needs it: a peer's typing, or a peer's change to a well-formed table", () => {
    const editor = createEditor({ doc: docWith(anchoredTable([["a", "b"]])) });
    const heard: EditorChange[] = [];
    editor.subscribe((change) => heard.push(change));
    editor.applyRemote({ ops: [{ type: "insert_inline", blockId: "pa", offset: 1, inlines: [{ text: "x" }] }], actor: peer });
    editor.applyRemote({ ops: [{ type: "set_block", blockId: "above", blockType: "heading", attrs: { level: 1 } }], actor: peer });
    expect(heard.map((change) => change.actor)).toEqual([peer, peer]);
  });

  it("keeps the local user's undo history: undo still undoes the user's own edit", () => {
    const editor = createEditor({ doc: docWith(anchoredTable([["a", "b"], ["c", "d"]])) });
    expect(editor.apply({ ops: [{ type: "insert_inline", blockId: "above", offset: 0, inlines: [{ text: "mine " }] }], actor: editor.actor }).ok).toBe(true);
    editor.applyRemote({ ops: [{ type: "insert_block", parentId: "t", index: 4, block: { id: "tr2", type: "table_row", children: [cell("e", "c0", "e"), cell("f", "gone", "f")] } }], actor: peer });
    expect(isShown(editor.doc, "f")).toBe(true);
    expect(editor.run("undo").ok).toBe(true);
    expect(findBlock(editor.doc, "above")!.content).toEqual([{ text: "above" }]);
    expect(isShown(editor.doc, "f")).toBe(true);
  });
});

describe("the editor repairs tables in the doc it loads", () => {
  it("shows a hidden cell's text at once and keeps the repair for a binding to write", () => {
    const damaged = docWith({ ...anchoredTable([["a", "b"]]), children: [...anchoredTable([["a", "b"]]).children!.filter((child) => child.id !== "c1")] });
    const editor = createEditor({ doc: damaged });
    expect(isShown(editor.doc, "b")).toBe(true);
    expectWellFormed(findBlock(editor.doc, "t")!);
    expect(editor.loadRepair?.actor).toEqual(repairer);
    expect(editor.loadRepair?.addToHistory).toBe(false);
    expect(editor.run("undo").ok).toBe(false);
    // Once the editor holds another doc, there is no load repair left to write.
    editor.apply({ ops: [{ type: "insert_inline", blockId: "above", offset: 0, inlines: [{ text: "x" }] }], actor: editor.actor });
    expect(editor.loadRepair).toBeNull();
  });

  it("changes nothing in a doc whose tables are well-formed", () => {
    const doc = docWith(anchoredTable([["a", "b"]]));
    const editor = createEditor({ doc });
    expect(editor.doc).toEqual(doc);
    expect(editor.loadRepair).toBeNull();
  });
});
