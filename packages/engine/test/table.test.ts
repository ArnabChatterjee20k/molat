import { describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { canRunCommand, createSchema, createState, findBlock, MAX_TABLE_COLUMNS, runCommand, tableGrid, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, EditorState } from "../src/index.ts";
import { anchoredTable, docWith, expectWellFormed, layout, mustGrid, positionalTable } from "./table-doc.ts";

const user: Actor = { kind: "user", id: "u1" };

/** A state with the caret at the start of a block. */
function stateAt(doc: Doc, blockId: string): EditorState {
  const point = { blockId, offset: 0 };
  return createState({ doc, selection: { kind: "text", anchor: point, head: point } });
}

function run(state: EditorState, command: string, args?: Record<string, unknown>): EditorState {
  const result = runCommand(state, command, args, user);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  const valid = validateDoc(result.value.state.doc, result.value.state.schema);
  if (!valid.ok) throw new Error(valid.error.message);
  return result.value.state;
}

/** Runs a command with the caret in cell `label` of table "t" and returns the new layout. */
function after(rows: string[][], label: string, command: string): string[] {
  const state = run(stateAt(docWith(anchoredTable(rows)), `p${label}`), command);
  expectWellFormed(findBlock(state.doc, "t")!);
  return layout(state.doc);
}

function caretBlock(state: EditorState): string {
  if (state.selection.kind !== "text") throw new Error("expected a text selection");
  return state.selection.head.blockId;
}

describe("tableGrid", () => {
  it("places cells without a column by position, after cells spanning down from rows above", () => {
    expect(layout(docWith(positionalTable([["a/r2", "b", "c"], ["d/c2"], ["e", "f/c2"]])))).toEqual(["a b c", "a d d", "e f f"]);
    expect(mustGrid(positionalTable([["a"]])).isAnchored).toBe(false);
  });

  it("places cells by the column they name, whatever their order in the row", () => {
    const table = anchoredTable([["a", "b"], ["c", "d"]]);
    const row = table.children![2]!;
    const swapped: Block = { ...table, children: [...table.children!.slice(0, 2), { ...row, children: [...row.children!].reverse() }, table.children![3]!] };
    expect(layout(docWith(swapped))).toEqual(["a b", "c d"]);
    expect(mustGrid(swapped).isAnchored).toBe(true);
  });

  it("reports orphans, overlaps, cells past the last column and gaps", () => {
    const table = anchoredTable([["a", "b"], ["c", "d"]]);
    const [c0, c1, r0, r1] = table.children!;
    const orphan: Block = { ...r1!, children: [r1!.children![0]!, { ...r1!.children![1]!, attrs: { column: "gone" } }] };
    const grid = mustGrid({ ...table, children: [c0!, c1!, { ...r0!, children: [{ ...r0!.children![0]!, attrs: { column: "c0", rowspan: 2 } }, r0!.children![1]!] }, orphan] });
    expect(grid.problems).toEqual([
      { kind: "overlap", cellId: "c" },
      { kind: "orphan", cellId: "d" },
      { kind: "gap", row: 1, column: 1 },
    ]);
    expect(grid.placeOfCell("c")).toBeUndefined();
    const outside = mustGrid({ ...table, children: [c0!, c1!, { ...r0!, children: [...r0!.children!, { id: "x", type: "table_cell", children: [] }] }] });
    expect(outside.problems).toEqual([{ kind: "outside", cellId: "x" }]);
  });

  it("clips spans to the table", () => {
    const table = anchoredTable([["a", "b"], ["c", "d"]]);
    const r0 = table.children![2]!;
    const grid = mustGrid({ ...table, children: [table.children![0]!, table.children![1]!, { ...r0, children: [{ ...r0.children![0]!, attrs: { column: "c0", colspan: 1e9, rowspan: 1e9 } }] }] });
    expect(grid.placeOfCell("a")).toMatchObject({ row: 0, column: 0, colspan: 2, rowspan: 1 });
  });

  it("finds the caption and refuses a block that is not a table", () => {
    const caption: Block = { id: "cap", type: "table_caption", content: [{ text: "Sales" }] };
    const table = anchoredTable([["a"]]);
    expect(mustGrid({ ...table, children: [caption, ...table.children!] }).caption?.id).toBe("cap");
    const result = tableGrid({ id: "p", type: "paragraph", content: [] });
    expect(!result.ok && result.error.code).toBe("not_a_table");
  });

  it("stays linear and capped on hostile tables", () => {
    const columns: Block[] = Array.from({ length: MAX_TABLE_COLUMNS }, (_, c) => ({ id: `c${c}`, type: "table_column" }));
    const cell = (r: number): Block => ({ id: `x${r}`, type: "table_cell", attrs: { column: "c0", colspan: 1e9 }, children: [{ id: `p${r}`, type: "paragraph", content: [] }] });
    const wide: Block = { id: "t", type: "table", children: [...columns, ...Array.from({ length: 999 }, (_, r): Block => ({ id: `r${r}`, type: "table_row", children: [cell(r)] }))] };
    // Many rows of one positional cell spanning a billion columns.
    const tall: Block = {
      id: "t",
      type: "table",
      children: Array.from({ length: 100_000 }, (_, r): Block => ({ id: `r${r}`, type: "table_row", children: [{ ...cell(r), attrs: { colspan: 1e9, rowspan: 1e9 } }] })),
    };
    const tooWide: Block = { id: "t", type: "table", children: [...columns, { id: "extra", type: "table_column" }, ...wide.children!.slice(MAX_TABLE_COLUMNS, MAX_TABLE_COLUMNS + 1)] };
    for (const [table, code] of [
      [wide, null],
      [tall, "too_large"],
      [tooWide, "too_large"],
    ] as const) {
      tableGrid(table);
      const start = performance.now();
      const result = tableGrid(table);
      expect(performance.now() - start).toBeLessThan(timeBudgetMs());
      expect(result.ok ? null : result.error.code).toBe(code);
    }
  });
});

describe("insertTable", () => {
  it("replaces an empty paragraph with a table, header row first, and leaves a paragraph after it", () => {
    const doc: Doc = { blocks: [{ id: "e", type: "paragraph", content: [] }] };
    const state = run(stateAt(doc, "e"), "insertTable");
    const table = state.doc.blocks[0]!;
    expect(table.type).toBe("table");
    expect(layout(state.doc, table.id)).toEqual([". . .", ". . .", ". . ."]);
    expect(mustGrid(table).rows.map((row) => row.attrs?.header ?? false)).toEqual([true, false, false]);
    expect(state.doc.blocks[1]).toMatchObject({ type: "paragraph", content: [] });
    expect(caretBlock(state)).toBe(mustGrid(table).cellAt(0, 0)!.block.children![0]!.id);
    expectWellFormed(table);
  });

  it("goes after a paragraph with text, with the size asked for", () => {
    const state = run(stateAt(docWith(anchoredTable([["a"]])), "above"), "insertTable", { rows: 2, columns: 4, headerRow: false });
    const table = state.doc.blocks[1]!;
    expect(state.doc.blocks[0]!.id).toBe("above");
    expect(layout(state.doc, table.id)).toEqual([". . . .", ". . . ."]);
    expect(mustGrid(table).rows.some((row) => row.attrs?.header)).toBe(false);
    // A block already follows, so no paragraph is added.
    expect(state.doc.blocks[2]!.id).toBe("t");
  });

  it("refuses bad sizes and places that don't allow tables", () => {
    const state = stateAt(docWith(anchoredTable([["a"]])), "above");
    for (const args of [{ rows: 0 }, { columns: 1.5 }, { rows: 1000, columns: 1000 }, { headerRow: "yes" }]) {
      const result = runCommand(state, "insertTable", args, user);
      expect(!result.ok && result.error.code).toBe("invalid_arguments");
    }
    const schema = createSchema({ blocks: { paragraph: { kind: "text" } }, marks: {}, atoms: {}, topLevel: ["paragraph"], defaultBlock: "paragraph" });
    const point = { blockId: "e", offset: 0 };
    const plain = createState({ schema, doc: { blocks: [{ id: "e", type: "paragraph", content: [] }] }, selection: { kind: "text", anchor: point, head: point } });
    expect(canRunCommand(plain, "insertTable", undefined, user)).toBe(false);
    const table = anchoredTable([["a"]]);
    const captioned = docWith({ ...table, children: [{ id: "cap", type: "table_caption", content: [] }, ...table.children!] });
    const inCaption = runCommand(stateAt(captioned, "cap"), "insertTable", undefined, user);
    expect(!inCaption.ok && inCaption.error.code).toBe("command_not_applicable");
  });

  it("undoes in one step", () => {
    const start = stateAt({ blocks: [{ id: "e", type: "paragraph", content: [{ text: "x" }] }] }, "e");
    const undone = undo(run(start, "insertTable"), user);
    expect(undone.ok && undone.value.state.doc).toEqual(start.doc);
  });
});

describe("insert rows", () => {
  it("adds an empty row before or after the caret's row", () => {
    expect(after([["a", "b"], ["c", "d"]], "a", "insertRowBefore")).toEqual([". .", "a b", "c d"]);
    expect(after([["a", "b"], ["c", "d"]], "a", "insertRowAfter")).toEqual(["a b", ". .", "c d"]);
    expect(after([["a", "b"], ["c", "d"]], "d", "insertRowAfter")).toEqual(["a b", "c d", ". ."]);
  });

  it("grows a cell spanning across the new row instead of adding one under it", () => {
    expect(after([["a/r2", "b"], ["c"]], "b", "insertRowAfter")).toEqual(["a b", "a .", "a c"]);
    // After the caret cell's last row.
    expect(after([["a/r2", "b"], ["c"]], "a", "insertRowAfter")).toEqual(["a b", "a c", ". ."]);
    expect(after([["a/c2"], ["b", "c"]], "a", "insertRowBefore")).toEqual([". .", "a a", "b c"]);
  });

  it("puts the caret in the new row, in the caret's column", () => {
    const state = run(stateAt(docWith(anchoredTable([["a", "b"]])), "pb"), "insertRowAfter");
    const grid = mustGrid(findBlock(state.doc, "t")!);
    expect(caretBlock(state)).toBe(grid.cellAt(1, 1)!.block.children![0]!.id);
  });

  it("makes the new row a header only between two header rows", () => {
    const table = anchoredTable([["a"], ["b"], ["c"]]);
    const children = table.children!.map((child) => (child.id === "tr0" || child.id === "tr1" ? { ...child, attrs: { header: true } } : child));
    const headers = (label: string, command: string) =>
      mustGrid(findBlock(run(stateAt(docWith({ ...table, children }), `p${label}`), command).doc, "t")!).rows.map((row) => row.attrs?.header === true);
    expect(headers("a", "insertRowAfter")).toEqual([true, true, true, false]);
    expect(headers("b", "insertRowAfter")).toEqual([true, true, false, false]);
    expect(headers("a", "insertRowBefore")).toEqual([false, true, true, false]);
  });
});

describe("insert columns", () => {
  it("adds an empty column before or after the caret's column, keeping cells in column order", () => {
    expect(after([["a", "b"], ["c", "d"]], "a", "insertColumnBefore")).toEqual([". a b", ". c d"]);
    expect(after([["a", "b"], ["c", "d"]], "a", "insertColumnAfter")).toEqual(["a . b", "c . d"]);
    expect(after([["a", "b"], ["c", "d"]], "d", "insertColumnAfter")).toEqual(["a b .", "c d ."]);
  });

  it("grows a cell spanning across the new column instead of adding one beside it", () => {
    expect(after([["a/c2"], ["b", "c"]], "b", "insertColumnAfter")).toEqual(["a a a", "b . c"]);
    expect(after([["a/c2r2", "b"], ["c"]], "b", "insertColumnBefore")).toEqual(["a a . b", "a a . c"]);
    expect(after([["a/c2r2", "x"], ["y"], ["b", "c", "z"]], "b", "insertColumnAfter")).toEqual(["a a a x", "a a a y", "b . c z"]);
  });
});

describe("header cells in new rows and columns", () => {
  /** Cell types of a table as rows of "h" (table_header) and "d" (table_cell). */
  const kinds = (state: EditorState) => {
    const grid = mustGrid(findBlock(state.doc, "t")!);
    return grid.rows.map((_, r) => grid.cells.filter((cell) => cell.row === r).map((cell) => (cell.block.type === "table_header" ? "h" : "d")).join(""));
  };
  /** A table read from HTML or Markdown: header cells, no column blocks and no header flags. */
  const imported = (rows: string[][], headers: string[]): Block => {
    const table = positionalTable(rows);
    const header = new Set(headers);
    return { ...table, children: table.children!.map((row) => ({ ...row, children: row.children!.map((cell) => (header.has(cell.id) ? { ...cell, type: "table_header" } : cell)) })) };
  };

  it("a new column has a header cell in a header row, as an imported table has", () => {
    const state = run(stateAt(docWith(imported([["a", "b"], ["c", "d"]], ["a", "b"])), "pb"), "insertColumnAfter");
    expect(kinds(state)).toEqual(["hhh", "ddd"]);
  });

  it("a new row has a header cell in a header column, and is plain below a header row", () => {
    const column = run(stateAt(docWith(imported([["a", "b"], ["c", "d"]], ["a", "c"])), "pc"), "insertRowAfter");
    expect(kinds(column)).toEqual(["hd", "hd", "hd"]);
    const row = run(stateAt(docWith(imported([["a", "b"], ["c", "d"]], ["a", "b"])), "pa"), "insertRowAfter");
    expect(kinds(row)).toEqual(["hh", "dd", "dd"]);
  });

  it("follows header flags on rows and columns", () => {
    const table = anchoredTable([["a", "b"], ["c", "d"]]);
    const flagged: Block = { ...table, children: table.children!.map((child) => (child.id === "c0" ? { ...child, attrs: { header: true } } : child)) };
    const state = run(stateAt(docWith(flagged), "pd"), "insertRowAfter");
    expect(kinds(state)).toEqual(["dd", "dd", "hd"]);
  });
});

describe("delete rows", () => {
  it("removes the caret's row and puts the caret in the row now in its place", () => {
    const state = run(stateAt(docWith(anchoredTable([["a", "b"], ["c", "d"], ["e", "f"]])), "pd"), "deleteRow");
    expect(layout(state.doc)).toEqual(["a b", "e f"]);
    expect(caretBlock(state)).toBe("pf");
    expect(after([["a", "b"], ["c", "d"]], "c", "deleteRow")).toEqual(["a b"]);
  });

  it("shortens cells spanning into it and moves cells starting in it down", () => {
    expect(after([["a/r3", "b"], ["c"], ["d"]], "c", "deleteRow")).toEqual(["a b", "a d"]);
    expect(after([["a/r2", "b"], ["c"], ["d", "e"]], "b", "deleteRow")).toEqual(["a c", "d e"]);
    expect(after([["x", "y", "z"], ["a", "b/r2", "c"], ["d", "e"]], "a", "deleteRow")).toEqual(["x y z", "d b e"]);
  });

  it("deletes the table with its last row", () => {
    const state = run(stateAt(docWith(anchoredTable([["a", "b"]])), "pa"), "deleteRow");
    expect(state.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "paragraph", "paragraph"]);
    expect(caretBlock(state)).toBe(state.doc.blocks[1]!.id);
  });
});

describe("delete columns", () => {
  it("removes the caret's column", () => {
    expect(after([["a", "b", "c"], ["d", "e", "f"]], "b", "deleteColumn")).toEqual(["a c", "d f"]);
    expect(after([["a", "b"], ["c", "d"]], "b", "deleteColumn")).toEqual(["a", "c"]);
  });

  it("shortens cells spanning across it and re-anchors cells starting in it", () => {
    expect(after([["a/c3"], ["b", "c", "d"]], "c", "deleteColumn")).toEqual(["a a", "b d"]);
    expect(after([["a/c2", "b"], ["c", "d", "e"]], "c", "deleteColumn")).toEqual(["a b", "d e"]);
    const state = run(stateAt(docWith(anchoredTable([["a/c2", "b"], ["c", "d", "e"]])), "pc"), "deleteColumn");
    expect(findBlock(state.doc, "a")!.attrs).toEqual({ column: "c1" });
  });

  it("removes a row left without cells and shortens cells spanning across it", () => {
    expect(after([["a", "b/r2"], ["c"], ["d", "e"]], "a", "deleteColumn")).toEqual(["b", "e"]);
  });

  it("deletes the table with its last column", () => {
    const state = run(stateAt(docWith(anchoredTable([["a"], ["b"]])), "pb"), "deleteColumn");
    expect(state.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "paragraph", "paragraph"]);
  });
});

describe("table commands", () => {
  it("give a table written without columns column blocks, named after the table", () => {
    const state = run(stateAt(docWith(positionalTable([["a/r2", "b"], ["c"]])), "pb"), "insertColumnAfter");
    const table = findBlock(state.doc, "t")!;
    expectWellFormed(table);
    expect(mustGrid(table).columns.map((column) => column.id).slice(0, 2)).toEqual(["tc0", "tc1"]);
    expect(layout(state.doc)).toEqual(["a b .", "a c ."]);
  });

  it("name columns deterministically when the derived id is taken, so two replicas anchoring at once agree", () => {
    const base = docWith(positionalTable([["a", "b"]]));
    const doc: Doc = { blocks: [{ id: "tc0", type: "paragraph", content: [] }, { id: "tc1.1", type: "paragraph", content: [] }, ...base.blocks] };
    const columns = (actor: Actor) => {
      const result = runCommand(stateAt(doc, "pb"), "insertRowAfter", undefined, actor);
      if (!result.ok) throw new Error(result.error.message);
      return mustGrid(findBlock(result.value.state.doc, "t")!).columns.map((column) => column.id);
    };
    expect(columns(user)).toEqual(["tc0.1", "tc1"]);
    expect(columns({ kind: "user", id: "u2" })).toEqual(["tc0.1", "tc1"]);
  });

  it("act on cellId when given, and refuse outside a table", () => {
    const doc = docWith(anchoredTable([["a", "b"], ["c", "d"]]));
    expect(layout(run(stateAt(doc, "above"), "deleteRow", { cellId: "c" }).doc)).toEqual(["a b"]);
    expect(layout(run(stateAt(doc, "above"), "insertColumnAfter", { cellId: "pa" }).doc)).toEqual(["a . b", "c . d"]);
    for (const command of ["insertRowBefore", "insertRowAfter", "insertColumnBefore", "insertColumnAfter", "deleteRow", "deleteColumn", "deleteTable"]) {
      const result = runCommand(stateAt(doc, "above"), command, undefined, user);
      expect(!result.ok && result.error.code).toBe("command_not_applicable");
    }
    const bad = runCommand(stateAt(doc, "pa"), "deleteRow", { cellId: 7 }, user);
    expect(!bad.ok && bad.error.code).toBe("invalid_arguments");
  });

  it("deleteTable replaces the table with an empty paragraph", () => {
    const state = run(stateAt(docWith(anchoredTable([["a", "b"]])), "pb"), "deleteTable");
    expect(state.doc.blocks.map((b) => b.content?.length)).toEqual([1, 0, 1]);
    expect(caretBlock(state)).toBe(state.doc.blocks[1]!.id);
  });

  it("undo restores the table exactly", () => {
    const start = stateAt(docWith(anchoredTable([["a/r2", "b"], ["c"]])), "pa");
    for (const command of ["insertRowAfter", "insertColumnBefore", "deleteRow", "deleteColumn", "deleteTable"]) {
      const undone = undo(run(start, command), user);
      expect(undone.ok && undone.value.state.doc, command).toEqual(start.doc);
    }
  });
});

describe("anchoring an older table", () => {
  it("is not part of the command's undo step, so another actor's edits on the anchored table survive the undo", () => {
    const ann: Actor = { kind: "user", id: "ann" };
    const bob: Actor = { kind: "user", id: "bob" };
    let state = stateAt(docWith(positionalTable([["a", "b"], ["c", "d"]])), "pa");
    const step = (actor: Actor, command: string, args?: Record<string, unknown>) => {
      const result = runCommand(state, command, args, actor);
      if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
      state = result.value.state;
    };
    step(ann, "insertRowAfter");
    step(bob, "insertColumnAfter", { cellId: "b" });
    const undone = undo(state, ann);
    if (!undone.ok) throw new Error(undone.error.message);
    const table = findBlock(undone.value.state.doc, "t")!;
    expectWellFormed(table);
    expect(layout(undone.value.state.doc)).toEqual(["a b .", "c d ."]);
  });
});

describe("tableGrid work cap", () => {
  it("counts the slots scanned for cells past the last column", () => {
    // One cell covering a 1000 × 500 area, and ten cells without a column in every row under it.
    const columns: Block[] = Array.from({ length: MAX_TABLE_COLUMNS }, (_, c) => ({ id: `c${c}`, type: "table_column" }));
    const paragraph = (id: string): Block => ({ id: `p${id}`, type: "paragraph", content: [] });
    const rows: Block[] = Array.from({ length: 500 }, (_, r) => ({
      id: `r${r}`,
      type: "table_row",
      children:
        r === 0
          ? [{ id: "big", type: "table_cell", attrs: { column: "c0", colspan: MAX_TABLE_COLUMNS, rowspan: 500 }, children: [paragraph("big")] }]
          : Array.from({ length: 10 }, (_, i): Block => ({ id: `x${r}-${i}`, type: "table_cell", children: [paragraph(`x${r}-${i}`)] })),
    }));
    const result = tableGrid({ id: "t", type: "table", children: [...columns, ...rows] });
    expect(!result.ok && result.error.code).toBe("too_large");
  });
});
