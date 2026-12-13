import { describe, expect, it } from "vitest";
import { createState, findBlock, runCommand, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, EditorState, Selection } from "../src/index.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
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
  // This process's CPU time, not wall-clock time (a busy runner's other processes also advance the wall clock). One
  // untimed run warms up, and the fastest of three counts, so a garbage collection in one run doesn't decide.
  function cpuMs(run: () => unknown): number {
    run();
    let fastest = Infinity;
    for (let i = 0; i < 3; i++) {
      const start = process.cpuUsage();
      run();
      const spent = process.cpuUsage(start);
      fastest = Math.min(fastest, (spent.user + spent.system) / 1000);
    }
    return fastest;
  }
  const tableOf = (rowCount: number) => createState({ doc: docWith(anchoredTable(Array.from({ length: rowCount }, (_, r) => Array.from({ length: 1000 }, (_, c) => `x${r}_${c}`)))) });
  const merge = (state: EditorState, cellIds: string[]) => runCommand(state, "mergeCells", { cellIds }, user);
  const allCells = (rowCount: number) => Array.from({ length: rowCount }, (_, r) => Array.from({ length: 1000 }, (_, c) => `x${r}_${c}`)).flat();

  it("refuses every cell of a 64,000-cell table with its own error, within half the budget", () => {
    const state = tableOf(64);
    const cellIds = allCells(64);
    const result = merge(state, cellIds);
    expect(result.ok ? null : result.error.code).toBe("command_not_applicable");
    const ms = cpuMs(() => merge(state, cellIds));
    console.log(`mergeCells of 64,000 cells: ${ms.toFixed(0)} ms of CPU time, fastest of 3`);
    expect(ms).toBeLessThan(timeBudgetMs() / 2);
  });

  it("takes under 32 times the CPU time for 8 times the cells (linear is about 8, a quadratic scan about 64)", () => {
    const small = tableOf(16);
    const large = tableOf(128);
    const smallIds = allCells(16);
    const largeIds = allCells(128);
    // Both sizes are refused for their size, so a change that stops early can't pass by timing two early exits.
    for (const [state, cellIds] of [[small, smallIds], [large, largeIds]] as const) {
      expect(merge(state, cellIds)).toMatchObject({ ok: false, error: { code: "command_not_applicable" } });
    }
    const smallMs = cpuMs(() => merge(small, smallIds));
    const largeMs = cpuMs(() => merge(large, largeIds));
    console.log(`mergeCells, 16,000 vs 128,000 cells: ${smallMs.toFixed(0)} ms vs ${largeMs.toFixed(0)} ms of CPU time`);
    // 32, not 24: a clean run read 17 (the per-cell cost rises a little between 16,000 and 128,000 cells), and the injected quadratic read 47.9.
    expect(largeMs / Math.max(smallMs, 1)).toBeLessThan(32);
  });

  it("merges 200,000 repeated cellIds in time, and in under 20 times the CPU time of 25,000", () => {
    const state = tableOf(2);
    const repeated = (count: number) => Array.from({ length: count }, (_, i) => `x${i % 2}_0`);
    const small = repeated(25_000);
    const large = repeated(200_000);
    expect(merge(state, large).ok).toBe(true);
    let smallMs = Infinity;
    let largeMs = Infinity;
    for (let round = 0; round < 2; round++) {
      smallMs = Math.min(smallMs, cpuMs(() => merge(state, small)));
      largeMs = Math.min(largeMs, cpuMs(() => merge(state, large)));
    }
    console.log(`mergeCells, 25,000 vs 200,000 repeated ids: ${smallMs.toFixed(0)} ms vs ${largeMs.toFixed(0)} ms of CPU time`);
    expect(largeMs).toBeLessThan(timeBudgetMs() / 2);
    expect(largeMs / Math.max(smallMs, 1)).toBeLessThan(20);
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
    const start = performance.now();
    const result = runCommand(state, "splitCell", { cellId: "a" }, user);
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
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
