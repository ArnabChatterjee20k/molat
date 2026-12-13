import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { createState, findBlock, repairTables, tableGrid, undo, validateDoc } from "../src/index.ts";
import type { Block, Doc, EditorState } from "../src/index.ts";
import { anchoredTable, docWith, expectWellFormed, layout, mustGrid, positionalTable, randomFrom, randomTable } from "./table-doc.ts";
import type { Random } from "./table-doc.ts";

function repaired(doc: Doc): EditorState {
  const result = repairTables(createState({ doc }));
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  const valid = validateDoc(result.value.state.doc, result.value.state.schema);
  if (!valid.ok) throw new Error(valid.error.message);
  return result.value.state;
}

/** Replaces blocks of the table by id. */
function edit(table: Block, change: (block: Block) => Block | null): Block {
  const walk = (block: Block): Block | null => {
    const changed = change(block);
    if (!changed) return null;
    return changed.children ? { ...changed, children: changed.children.map(walk).filter((child): child is Block => child !== null) } : changed;
  };
  return walk(table)!;
}

function cell(id: string, column: string, text = id, spans: Record<string, number> = {}): Block {
  return { id, type: "table_cell", attrs: { column, ...spans }, children: [{ id: `p${id}`, type: "paragraph", content: text ? [{ text }] : [] }] };
}

describe("repairTables", () => {
  it("removes the cells of a deleted column (an inserted row's cell for it)", () => {
    const table = edit(anchoredTable([["a", "b"], ["c", "d"]]), (block) => (block.id === "c1" ? null : block));
    const state = repaired(docWith(table));
    expect(layout(state.doc)).toEqual(["a", "c"]);
    expectWellFormed(findBlock(state.doc, "t")!);
  });

  it("moves a cell inserted inside a merged area into the merged cell", () => {
    // a was merged over two columns while a column was inserted between them, with x in it.
    const base = anchoredTable([["a/c2"], ["b", "c"]]);
    const table = edit(base, (block) => {
      if (block.id === "t") return { ...block, children: [block.children![0]!, { id: "cx", type: "table_column" }, ...block.children!.slice(1)] };
      if (block.id === "tr0") return { ...block, children: [...block.children!, cell("x", "cx")] };
      if (block.id === "tr1") return { ...block, children: [block.children![0]!, cell("y", "cx"), block.children![1]!] };
      return block;
    });
    expect(mustGrid(table).problems).toEqual([{ kind: "overlap", cellId: "x" }, { kind: "gap", row: 0, column: 2 }]);
    const state = repaired(docWith(table));
    expect(findBlock(state.doc, "x")).toBeUndefined();
    expect(findBlock(state.doc, "a")!.children!.map((child) => child.id)).toEqual(["pa", "px"]);
    // The gap stays for a person to fill.
    expect(mustGrid(findBlock(state.doc, "t")!).problems).toEqual([{ kind: "gap", row: 0, column: 2 }]);
  });

  it("drops an empty hidden cell instead of moving its empty paragraph", () => {
    const table = edit(anchoredTable([["a/c2"], ["b", "c"]]), (block) => (block.id === "tr0" ? { ...block, children: [...block.children!, cell("x", "c1", "")] } : block));
    const state = repaired(docWith(table));
    expect(findBlock(state.doc, "a")!.children!.map((child) => child.id)).toEqual(["pa"]);
    expectWellFormed(findBlock(state.doc, "t")!);
  });

  it("removes a row left without cells and shortens cells spanning across it", () => {
    const table = edit(anchoredTable([["a/r3", "b"], ["c"], ["d"]]), (block) => {
      if (block.id === "c") return cell("c", "gone");
      return block;
    });
    const state = repaired(docWith(table));
    expect(layout(state.doc)).toEqual(["a b", "a d"]);
    expect(findBlock(state.doc, "a")!.attrs).toEqual({ column: "c0", rowspan: 2 });
  });

  it("replaces a table whose columns are all gone with an empty paragraph", () => {
    const table = edit(anchoredTable([["a", "b"]]), (block) => (block.type === "table_column" ? null : block));
    const state = repaired(docWith(table));
    expect(state.doc.blocks.map((block) => block.type)).toEqual(["paragraph", "paragraph", "paragraph"]);
  });

  it("anchors a table written without columns, and leaves well-formed tables alone", () => {
    const state = repaired(docWith(positionalTable([["a/r2", "b"], ["c"]])));
    expectWellFormed(findBlock(state.doc, "t")!);
    const untouched = repairTables(createState({ doc: docWith(anchoredTable([["a", "b"]])) }));
    expect(untouched.ok && untouched.value.transaction.ops).toEqual([]);
  });

  it("is not undoable", () => {
    const table = edit(anchoredTable([["a", "b"], ["c", "d"]]), (block) => (block.id === "c1" ? null : block));
    const state = repaired(docWith(table));
    const undone = undo(state, { kind: "system", id: "table-repair" });
    expect(!undone.ok && undone.error.code).toBe("nothing_to_undo");
  });
});

/** A well-formed table broken the ways concurrent edits break one. */
function damaged(r: Random): Block {
  let table: Block | null = null;
  while (table === null) table = randomTable(r, true);
  const columns = table.children!.filter((child) => child.type === "table_column").map((column) => column.id);
  const rows = table.children!.filter((child) => child.type === "table_row").map((row) => row.id);
  let extra = 0;
  for (let i = 0; i <= r.int(3); i++) {
    const kind = r.int(3);
    const deadColumn = kind === 0 ? r.pick(columns) : null;
    const rowId = r.pick(rows);
    table = edit(table, (block) => {
      if (deadColumn !== null && block.id === deadColumn) return null;
      if (kind === 1 && block.id === rowId) return { ...block, children: [...block.children!, cell(`n${extra++}`, r.pick([...columns, "gone"]), r.chance(0.5) ? "new" : "")] };
      if (kind === 2 && block.type === "table_cell" && r.chance(0.3)) return { ...block, attrs: { ...block.attrs, colspan: 1 + r.int(3), rowspan: 1 + r.int(3) } };
      if (kind === 3 && block.id === rowId && block.children!.length > 1) return { ...block, children: block.children!.slice(1) };
      return block;
    });
  }
  return table;
}

describe("repairTables (property)", () => {
  it("leaves only gaps, keeps the doc valid, and a second repair changes nothing", () => {
    fc.assert(
      fc.property(fc.integer(), (seed) => {
        const r = randomFrom(seed);
        const doc = docWith(damaged(r));
        const valid = validateDoc(doc, createState().schema);
        if (!valid.ok) return; // e.g. a row emptied by the damage: sync can't produce it either.
        const state = repaired(doc);
        const table = findBlock(state.doc, "t");
        if (table && table.type === "table") {
          const grid = tableGrid(table);
          expect(grid.ok).toBe(true);
          if (grid.ok) expect(grid.value.problems.filter((problem) => problem.kind !== "gap")).toEqual([]);
        }
        const again = repairTables(state);
        expect(again.ok && again.value.transaction.ops).toEqual([]);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
