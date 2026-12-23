import { describe, expect, it } from "vitest";
import { createState, findBlock, redo, runCommand, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, EditorState, Selection } from "../src/index.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { anchoredTable, docWith, expectWellFormed, layout, mustGrid } from "./table-doc.ts";

const user: Actor = { kind: "user", id: "u1" };

function stateWith(rows: string[][], selection: Selection): EditorState {
  return createState({ doc: docWith(anchoredTable(rows)), selection });
}
const caretIn = (label: string): Selection => ({ kind: "text", anchor: { blockId: `p${label}`, offset: 0 }, head: { blockId: `p${label}`, offset: 0 } });
const cells = (...labels: string[]): Selection => ({ kind: "blocks", blockIds: labels });

function run(state: EditorState, command: string, args?: Record<string, unknown>): EditorState {
  const result = runCommand(state, command, args, user);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  const valid = validateDoc(result.value.state.doc, result.value.state.schema);
  if (!valid.ok) throw new Error(valid.error.message);
  expectWellFormed(findBlock(result.value.state.doc, "t")!);
  return result.value.state;
}

function refused(state: EditorState, command: string, args?: Record<string, unknown>): string | undefined {
  const result = runCommand(state, command, args, user);
  return result.ok ? undefined : result.error.code;
}

/** The labels of the paragraphs in a cell. */
function texts(state: EditorState, cellId: string): string[] {
  return findBlock(state.doc, cellId)!.children!.map((child) => child.content!.map((inline) => ("text" in inline ? inline.text : "")).join(""));
}

describe("mergeCells on many cells", () => {
  // How the work grows with the cells is counted in table-cells-growth.test.ts.
  const names = (rowCount: number) => Array.from({ length: rowCount }, (_, r) => Array.from({ length: 1000 }, (_, c) => `x${r}_${c}`));
  const tableOf = (rowCount: number) => createState({ doc: docWith(anchoredTable(names(rowCount))) });
  const merge = (state: EditorState, cellIds: string[]) => runCommand(state, "mergeCells", { cellIds }, user);

  it.each([
    ["every cell", (cellIds: string[]) => cellIds],
    ["two opposite corners", (cellIds: string[]) => [cellIds[0]!, cellIds[cellIds.length - 1]!]],
  ])("refuses a 64,000-cell table named by %s with its own error, in time", (_, named) => {
    const state = tableOf(64);
    const cellIds = named(names(64).flat());
    merge(state, cellIds); // warm-up
    const { ms, value } = timeFastest(() => merge(state, cellIds));
    expect(value).toMatchObject({ ok: false, error: { code: "command_not_applicable", message: "A merge may move at most 5000 cells and blocks." } });
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("still names an id that isn't there, after more cells than a merge may move", () => {
    const result = merge(tableOf(6), [...names(6).flat(), "gone"]);
    expect(result).toMatchObject({ ok: false, error: { code: "block_not_found" } });
  });

  it("merges 200,000 repeated cellIds in time", () => {
    const state = tableOf(2);
    const repeated = Array.from({ length: 200_000 }, (_, i) => `x${i % 2}_0`);
    merge(state, repeated); // warm-up
    const { ms, value } = timeFastest(() => merge(state, repeated));
    expect(value.ok).toBe(true);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("mergeCells", () => {
  it("merges selected cells into the first, moving their content in reading order", () => {
    const state = run(stateWith([["a", "b", "c"], ["d", "e", "f"]], cells("e", "a")), "mergeCells");
    expect(layout(state.doc)).toEqual(["a a c", "a a f"]);
    expect(texts(state, "a")).toEqual(["a", "b", "d", "e"]);
    expect(findBlock(state.doc, "a")!.attrs).toEqual({ column: "c0", colspan: 2, rowspan: 2 });
  });

  it("merges the cells at both ends of a text selection, and cells named by cellIds", () => {
    const range: Selection = { kind: "text", anchor: { blockId: "pa", offset: 0 }, head: { blockId: "pb", offset: 1 } };
    expect(layout(run(stateWith([["a", "b"], ["c", "d"]], range), "mergeCells").doc)).toEqual(["a a", "c d"]);
    expect(layout(run(stateWith([["a", "b"], ["c", "d"]], caretIn("a")), "mergeCells", { cellIds: ["b", "d"] }).doc)).toEqual(["a b", "c b"]);
  });

  it("grows the area until no merged cell sticks out of it", () => {
    const state = run(stateWith([["a", "b/r2", "c"], ["d", "e"]], cells("a", "b")), "mergeCells");
    expect(layout(state.doc)).toEqual(["a a c", "a a e"]);
  });

  it("removes a row the merge leaves empty and shortens spans across it", () => {
    const state = run(stateWith([["a", "b"], ["c", "d"]], cells("a", "d")), "mergeCells");
    expect(layout(state.doc)).toEqual(["a a"]);
    expect(findBlock(state.doc, "a")!.attrs).toEqual({ column: "c0", colspan: 2 });
  });

  it("refuses one cell, cells of two tables, and undoes exactly", () => {
    expect(refused(stateWith([["a", "b"]], cells("a")), "mergeCells")).toBe("command_not_applicable");
    expect(refused(stateWith([["a", "b"]], caretIn("a")), "mergeCells")).toBe("command_not_applicable");
    const start = stateWith([["a", "b"], ["c", "d"]], cells("a", "d"));
    const undone = undo(run(start, "mergeCells"), user);
    expect(undone.ok && undone.value.state.doc).toEqual(start.doc);
  });
});

describe("splitCell", () => {
  it("splits a merged cell into empty cells, keeping its content in the first", () => {
    const state = run(stateWith([["a/c2r2", "b"], ["c"], ["d", "e", "f"]], caretIn("a")), "splitCell");
    expect(layout(state.doc)).toEqual(["a . b", ". . c", "d e f"]);
    expect(findBlock(state.doc, "a")!.attrs).toEqual({ column: "c0" });
  });

  it("makes header cells when it splits a header cell", () => {
    const doc = docWith(anchoredTable([["a/c2"], ["b", "c"]]));
    const header = { blocks: doc.blocks.map((block) => (block.id === "t" ? { ...block, children: block.children!.map((child) => (child.id === "tr0" ? { ...child, children: child.children!.map((c) => ({ ...c, type: "table_header" })) } : child)) } : block)) };
    const state = run(createState({ doc: header, selection: caretIn("a") }), "splitCell");
    expect(findBlock(state.doc, "tr0")!.children!.map((c) => c.type)).toEqual(["table_header", "table_header"]);
  });

  it("refuses, within budget, a split that would add more cells than insertTable may", () => {
    // 101 × 100 slots: 10,099 new cells, one past MAX_INSERTED_TABLE_CELLS.
    const rows = [["a/c101r100", "b0"], ...Array.from({ length: 99 }, (_, r) => [`b${r + 1}`])];
    const state = createState({ doc: docWith(anchoredTable(rows)) });
    runCommand(state, "splitCell", { cellId: "a" }, user);
    const { ms, value: result } = timeFastest(() => runCommand(state, "splitCell", { cellId: "a" }, user));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(result.ok ? null : result.error.code).toBe("command_not_applicable");
  });

  it("refuses a cell that isn't merged", () => {
    expect(refused(stateWith([["a", "b"]], caretIn("a")), "splitCell")).toBe("command_not_applicable");
  });

  it("undoes a merge's effect: merge then split gives the same grid shape", () => {
    const merged = run(stateWith([["a", "b"], ["c", "d"]], cells("a", "b")), "mergeCells");
    expect(layout(run(merged, "splitCell", { cellId: "a" }).doc)).toEqual(["a .", "c d"]);
  });
});

describe("headers, widths and caption", () => {
  it("toggles the caret's row and column as headers", () => {
    let state = run(stateWith([["a", "b"], ["c", "d"]], caretIn("d")), "toggleHeaderRow");
    expect(mustGrid(findBlock(state.doc, "t")!).rows.map((row) => row.attrs?.header === true)).toEqual([false, true]);
    state = run(state, "toggleHeaderRow");
    expect(findBlock(state.doc, "tr1")!.attrs).toBeUndefined();
    state = run(state, "toggleHeaderColumn");
    expect(findBlock(state.doc, "c1")!.attrs).toEqual({ header: true });
  });

  it("turns off a header row or column made of header cells without the flag, as read from Markdown or HTML", () => {
    const asHeaders = (table: Block, isHeaderCell: (cell: Block, row: number) => boolean): Block => ({
      ...table,
      children: table.children!.map((child) =>
        child.type !== "table_row" ? child : { ...child, children: child.children!.map((c) => (isHeaderCell(c, Number(child.id.slice(2))) ? { ...c, type: "table_header" } : c)) },
      ),
    });
    const types = (state: EditorState) => mustGrid(findBlock(state.doc, "t")!).rows.map((row) => row.children!.map((c) => (c.type === "table_header" ? "th" : "td")).join(" "));
    // Row 0 is a header row of <th> cells.
    const headerRow = createState({ doc: docWith(asHeaders(anchoredTable([["a", "b"], ["c", "d"]]), (_, row) => row === 0)), selection: caretIn("a") });
    let state = run(headerRow, "toggleHeaderRow");
    expect(types(state)).toEqual(["td td", "td td"]);
    expect(findBlock(state.doc, "tr0")!.attrs).toBeUndefined();
    state = run(state, "toggleHeaderRow");
    expect(findBlock(state.doc, "tr0")!.attrs).toEqual({ header: true });
    // Column 0 is a header column of <th> cells, and row 0 a header row: turning off the column keeps a's <th>.
    const both = createState({ doc: docWith(asHeaders(anchoredTable([["a", "b"], ["c", "d"]]), (c, row) => row === 0 || c.id === "c")), selection: caretIn("c") });
    state = run(both, "toggleHeaderColumn");
    expect(types(state)).toEqual(["th th", "td td"]);
    expect(findBlock(state.doc, "c0")!.attrs).toBeUndefined();
    const undone = undo(state, user);
    if (!undone.ok) throw new Error(undone.error.message);
    expect(types(undone.value.state)).toEqual(["th th", "th td"]);
    // In a one-row header table, a column's only cell is also in the header row: turning the column off still turns it off.
    const oneRow = createState({ doc: docWith(asHeaders(anchoredTable([["a", "b"]]), () => true)), selection: caretIn("a") });
    state = run(oneRow, "toggleHeaderColumn");
    expect(types(state)).toEqual(["td th"]);
  });

  it("turning off a header column keeps the header row it was part of", () => {
    const headerCells = (table: Block): Block => ({
      ...table,
      children: table.children!.map((child) => (child.type !== "table_row" ? child : { ...child, children: child.children!.map((c) => ({ ...c, type: "table_header" })) })),
    });
    const state = run(createState({ doc: docWith(headerCells(anchoredTable([["a", "b"]]))), selection: caretIn("a") }), "toggleHeaderColumn");
    expect(findBlock(state.doc, "tr0")!.attrs).toEqual({ header: true });
    expect(findBlock(state.doc, "a")!.type).toBe("table_cell");
    expect(findBlock(state.doc, "b")!.type).toBe("table_header");
  });

  it("sets and clears the width of the caret's column", () => {
    let state = run(stateWith([["a/c2"], ["b", "c"]], caretIn("c")), "setColumnWidth", { width: 140 });
    expect(findBlock(state.doc, "c1")!.attrs).toEqual({ width: 140 });
    state = run(state, "setColumnWidth", { width: null });
    expect(findBlock(state.doc, "c1")!.attrs).toBeUndefined();
    // A merged cell sets its first column.
    expect(findBlock(run(stateWith([["a/c2"], ["b", "c"]], caretIn("a")), "setColumnWidth", { width: 90 }).doc, "c0")!.attrs).toEqual({ width: 90 });
    for (const width of [0, 0.5, 1e-9, -5, 1e9, "wide", undefined]) expect(refused(stateWith([["a"]], caretIn("a")), "setColumnWidth", { width })).toBe("invalid_arguments");
  });

  it("adds a caption with the caret in it, and removes it", () => {
    const added = run(stateWith([["a"]], caretIn("a")), "toggleCaption");
    const caption = mustGrid(findBlock(added.doc, "t")!).caption!;
    expect(caption.type).toBe("table_caption");
    expect(added.selection).toEqual({ kind: "text", anchor: { blockId: caption.id, offset: 0 }, head: { blockId: caption.id, offset: 0 } });
    const removed = run(added, "toggleCaption");
    expect(mustGrid(findBlock(removed.doc, "t")!).caption).toBeNull();
    expect(removed.selection).toEqual(caretIn("a"));
  });
});

describe("insertCell", () => {
  /** A state whose table lacks the cells named `gone`. */
  function lacking(gone: string[], table = anchoredTable([["a", "b"], ["c", "d"]])): EditorState {
    const without = (block: Block): Block => (block.children ? { ...block, children: block.children.filter((child) => !gone.includes(child.id)).map(without) } : block);
    return createState({ doc: docWith(without(table)), selection: caretIn("a") });
  }
  const slot = (row: unknown, column: unknown) => ({ tableId: "t", row, column });

  it("makes the missing cell with the caret in it, and is no undo step", () => {
    let state = run(lacking(["b"]), "insertCell", slot(0, 1));
    const cell = mustGrid(findBlock(state.doc, "t")!).cellAt(0, 1)!.block;
    expect(cell).toMatchObject({ type: "table_cell", attrs: { column: "c1" }, children: [{ type: "paragraph", content: [] }] });
    expect(state.selection).toMatchObject({ kind: "text", head: { blockId: cell.children![0]!.id, offset: 0 } });
    expect(undo(state, user).ok).toBe(false);

    state = run(state, "insertText", { text: "x" });
    const undone = undo(state, user);
    expect(undone.ok && findBlock(undone.value.state.doc, cell.id)!.children![0]!.content).toEqual([]);
  });

  it("leaves what can be redone", () => {
    const typed = runCommand(lacking(["b"]), "insertText", { text: "x" }, user);
    const undone = typed.ok ? undo(typed.value.state, user) : typed;
    if (!undone.ok) throw new Error(undone.error.message);
    const redone = redo(run(undone.value.state, "insertCell", slot(0, 1)), user);
    expect(redone.ok && texts(redone.value.state, "a")).toEqual(["xa"]);
  });

  it("keeps a row of header cells a header row", () => {
    const table = anchoredTable([["a", "b"], ["c", "d"]]);
    const asHeaders = { ...table, children: table.children!.map((child) => (child.id === "tr0" ? { ...child, children: child.children!.map((cell) => ({ ...cell, type: "table_header" })) } : child)) };
    const state = run(lacking(["b"], asHeaders), "insertCell", slot(0, 1));
    expect(mustGrid(findBlock(state.doc, "t")!).cellAt(0, 1)!.block.type).toBe("table_header");

    // Under a header row, the column's header cell doesn't make the new cell one.
    const below = run(lacking(["d"], asHeaders), "insertCell", slot(1, 1));
    expect(mustGrid(findBlock(below.doc, "t")!).cellAt(1, 1)!.block.type).toBe("table_cell");
  });

  it("refuses a place that has a cell, one outside the table, and arguments it can't read", () => {
    const state = lacking(["b"]);
    expect(refused(state, "insertCell", slot(0, 0))).toBe("command_not_applicable");
    for (const [row, column] of [[2, 0], [0, 2], [-1, 0], [0, -1]]) expect(refused(state, "insertCell", slot(row, column))).toBe("command_not_applicable");
    expect(refused(state, "insertCell", { ...slot(0, 1), tableId: "gone" })).toBe("block_not_found");
    expect(refused(state, "insertCell", { ...slot(0, 1), tableId: "pa" })).toBe("not_a_table");
    for (const args of [undefined, slot("0", 1), slot(0.5, 1), { row: 0, column: 1 }]) expect(refused(state, "insertCell", args)).toBe("invalid_arguments");
  });
});
