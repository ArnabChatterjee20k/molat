import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { applyTransaction, createState, findBlock, MAX_REPAIRED_BLOCKS, MAX_TABLE_COLUMNS, redo, repairTables, runCommand, tableGrid, undo, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, EditorState, Selection } from "../src/index.ts";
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
  it("keeps cells holding text whose column is gone, in a new column at the table's end (#619)", () => {
    const table = edit(anchoredTable([["a", "b"], ["c", "d"]]), (block) => (block.id === "c1" ? null : block));
    const state = repaired(docWith(table));
    // b and d share the new column, named after the first of them.
    expect(layout(state.doc)).toEqual(["a b", "c d"]);
    expect(findBlock(state.doc, "t")!.children!.filter((child) => child.type === "table_column").map((column) => column.id)).toEqual(["c0", "b.column"]);
    expect(texts(state, "b")).toEqual(["b"]);
    expectWellFormed(findBlock(state.doc, "t")!);
  });

  it("keeps an orphan before every shown cell of its row, moving it to the row's end, and pads the other rows (#619)", () => {
    const table = edit(anchoredTable([["a", "b"], ["c", "d"]]), (block) => (block.id === "tr0" ? { ...block, children: [cell("o", "gone"), ...block.children!] } : block));
    const state = repaired(docWith(table));
    expect(layout(state.doc)).toEqual(["a b o", "c d ."]);
    expect(texts(state, "a")).toEqual(["a"]);
    expect(texts(state, "tr1.o.column")).toEqual([""]);
    expectWellFormed(findBlock(state.doc, "t")!);
  });

  it("keeps a cell holding text that was inserted inside a merged area, in a new column (#619)", () => {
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
    expect(texts(state, "x")).toEqual(["x"]);
    expect(findBlock(state.doc, "a")!.children!.map((child) => child.id)).toEqual(["pa"]);
    // The gap stays for a person to fill.
    expect(mustGrid(findBlock(state.doc, "t")!).problems).toEqual([{ kind: "gap", row: 0, column: 2 }]);
    expect(layout(state.doc)).toEqual(["a a _ x", "b y c ."]);
  });

  it("drops an empty hidden cell instead of moving its empty paragraph", () => {
    const table = edit(anchoredTable([["a/c2"], ["b", "c"]]), (block) => (block.id === "tr0" ? { ...block, children: [...block.children!, cell("x", "c1", "")] } : block));
    const state = repaired(docWith(table));
    expect(findBlock(state.doc, "a")!.children!.map((child) => child.id)).toEqual(["pa"]);
    expectWellFormed(findBlock(state.doc, "t")!);
  });

  it("removes a row left without cells and shortens cells spanning across it", () => {
    const table = edit(anchoredTable([["a/r3", "b"], ["c"], ["d"]]), (block) => {
      if (block.id === "c") return cell("c", "gone", "");
      return block;
    });
    const state = repaired(docWith(table));
    expect(layout(state.doc)).toEqual(["a b", "a d"]);
    expect(findBlock(state.doc, "a")!.attrs).toEqual({ column: "c0", rowspan: 2 });
  });

  it("keeps the cells holding text of a table whose columns are all gone, in new columns, and drops the empty ones (#619)", () => {
    const table = edit(anchoredTable([["a", "b"], ["c", "e"]]), (block) => (block.type === "table_column" ? null : block.id === "pe" ? { ...block, content: [] } : block));
    const state = repaired(docWith(table));
    expect(layout(state.doc)).toEqual(["a b", "c ."]);
    expect(findBlock(state.doc, "e")).toBeUndefined();
    expectWellFormed(findBlock(state.doc, "t")!);
  });

  it("replaces a table whose columns are all gone and whose cells are empty with its caption as a paragraph", () => {
    const table = edit(anchoredTable([["a", "b"]]), (block) => (block.type === "table_column" ? null : block.type === "paragraph" ? { ...block, content: [] } : block));
    const captioned = edit(table, (block) => (block.id === "t" ? { ...block, children: [{ id: "cap", type: "table_caption", content: [{ text: "Sales" }] }, ...block.children!] } : block));
    const kept = repaired(docWith(captioned));
    expect(kept.doc.blocks.map((block) => block.id)).toEqual(["above", "cap", "below"]);
    expect(findBlock(kept.doc, "cap")).toEqual({ id: "cap", type: "paragraph", content: [{ text: "Sales" }] });
  });

  it("keeps the text of every caption when it replaces a table, as paragraphs in order", () => {
    // Two people ran toggleCaption at once, then the columns were deleted (the cells are empty).
    const table = edit(anchoredTable([["a", "b"]]), (block) => (block.type === "table_column" ? null : block.type === "paragraph" ? { ...block, content: [] } : block));
    const captions: Block[] = [
      { id: "capA", type: "table_caption", content: [{ text: "Caption A" }] },
      { id: "capB", type: "table_caption", content: [{ text: "Caption B" }] },
    ];
    const state = repaired(docWith({ ...table, children: [...captions, ...table.children!] }));
    expect(state.doc.blocks.map((block) => block.id)).toEqual(["above", "capA", "capB", "below"]);
    expect(findBlock(state.doc, "capB")).toEqual({ id: "capB", type: "paragraph", content: [{ text: "Caption B" }] });
  });

  it("folds the captions two people added at once into the first, in order, keeping their marks", () => {
    const captions: Block[] = [
      { id: "capA", type: "table_caption", content: [{ text: "Sales " }] },
      { id: "capB", type: "table_caption", content: [{ text: "2026", marks: [{ type: "bold" }] }] },
      { id: "capC", type: "table_caption", content: [] },
    ];
    const table = anchoredTable([["a", "b"]]);
    const state = repaired(docWith({ ...table, children: [...captions, ...table.children!] }));
    const kept = findBlock(state.doc, "t")!.children!.filter((child) => child.type === "table_caption");
    expect(kept).toEqual([{ id: "capA", type: "table_caption", content: [{ text: "Sales " }, { text: "2026", marks: [{ type: "bold" }] }] }]);
    expectWellFormed(findBlock(state.doc, "t")!);
    const again = repairTables(state);
    expect(again.ok && again.value.transaction.ops).toEqual([]);
  });

  it("folds only the captions in a row at the table's start: one after the rows stays as it is (#636)", () => {
    const table = anchoredTable([["a", "b"]]);
    const children: Block[] = [
      { id: "capA", type: "table_caption", content: [{ text: "A" }] },
      { id: "capB", type: "table_caption", content: [{ text: "B" }] },
      ...table.children!,
      { id: "capZ", type: "table_caption", content: [{ text: "Z" }] },
    ];
    const state = repaired(docWith({ ...table, children }));
    const kept = findBlock(state.doc, "t")!.children!.filter((child) => child.type === "table_caption");
    expect(kept).toEqual([
      { id: "capA", type: "table_caption", content: [{ text: "AB" }] },
      { id: "capZ", type: "table_caption", content: [{ text: "Z" }] },
    ]);
    // A lone caption at the start and one after the rows: nothing to fold, so nothing changes.
    const again = repairTables(state);
    expect(again.ok && again.value.transaction.ops).toEqual([]);
    const notLeading = repairTables(createState({ doc: docWith({ ...table, children: [...table.children!, { id: "capY", type: "table_caption", content: [{ text: "Y" }] }, { id: "capZ", type: "table_caption", content: [{ text: "Z" }] }] }) }));
    expect(notLeading.ok && notLeading.value.transaction.ops).toEqual([]);
  });

  it("folds captions while it repairs the cells of the same table", () => {
    const table = edit(anchoredTable([["a", "b"], ["c", "d"]]), (block) => (block.id === "c1" ? null : block));
    const captions: Block[] = [
      { id: "capA", type: "table_caption", content: [{ text: "A" }] },
      { id: "capB", type: "table_caption", content: [{ text: "B" }] },
    ];
    const state = repaired(docWith({ ...table, children: [...captions, ...table.children!] }));
    expect(findBlock(state.doc, "capA")!.content).toEqual([{ text: "AB" }]);
    expect(findBlock(state.doc, "capB")).toBeUndefined();
    expect(layout(state.doc)).toEqual(["a b", "c d"]);
  });

  it("replaces an empty table with a paragraph whose id comes from the table's, so replicas repairing at once agree", () => {
    const empty = edit(anchoredTable([["e", "f"]]), (block) => (block.type === "table_column" ? null : block.type === "paragraph" ? { ...block, content: [] } : block));
    const at = (doc: Doc, actor: Actor) => {
      const result = repairTables(createState({ doc }), actor);
      if (!result.ok) throw new Error(result.error.message);
      return result.value.state.doc;
    };
    expect(at(docWith(empty), { kind: "user", id: "a" }).blocks.map((block) => block.id)).toEqual(["above", "tp", "below"]);
    expect(at(docWith(empty), { kind: "user", id: "b" })).toEqual(at(docWith(empty), { kind: "user", id: "a" }));
    const taken: Doc = { blocks: [...docWith(empty).blocks, { id: "tp", type: "paragraph", content: [] }] };
    expect(at(taken, { kind: "user", id: "a" }).blocks.map((block) => block.id)).toEqual(["above", "tp.1", "below", "tp"]);
  });

  it("keeps an overlapping cell of an older table, in a new column", () => {
    // w starts at column 2 (after v and u) and runs into z, which spans down from the row above.
    const state = repaired(docWith(positionalTable([["x", "y", "q", "z/r2"], ["v", "u", "w/c2"]])));
    expect(texts(state, "u")).toEqual(["u"]);
    expect(texts(state, "w")).toEqual(["w"]);
    expect(layout(state.doc)).toEqual(["x y q z .", "v u _ z w"]);
  });

  it("keeps an orphan holding text in each of 100 rows, all in one new column (#678)", () => {
    const rows = Array.from({ length: 100 }, (_, r) => [`a${r}`, `b${r}`]);
    const table = edit(anchoredTable(rows), (block) => (block.type === "table_row" ? { ...block, children: [...block.children!, cell(`o${block.id.slice(2)}`, "gone")] } : block));
    const state = repaired(docWith(table));
    const repairedTable = findBlock(state.doc, "t")!;
    expectWellFormed(repairedTable);
    expect(repairedTable.children!.filter((child) => child.type === "table_column").map((column) => column.id)).toEqual(["c0", "c1", "o0.column"]);
    expect(layout(state.doc)).toEqual(rows.map(([a, b], r) => `${a} ${b} o${r}`));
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

/** The text of each paragraph in a block. */
function texts(state: EditorState, id: string): string[] {
  return findBlock(state.doc, id)!.children!.map((child) => child.content!.map((inline) => ("text" in inline ? inline.text : "")).join(""));
}

function allText(doc: Doc): string {
  return JSON.stringify(doc.blocks);
}

describe("repairTables after concurrent edits and undo", () => {
  const ann: Actor = { kind: "user", id: "ann" };
  const bob: Actor = { kind: "user", id: "bob" };
  const caretIn = (id: string): Selection => ({ kind: "text", anchor: { blockId: id, offset: 0 }, head: { blockId: id, offset: 0 } });
  const must = (result: ReturnType<typeof repairTables>): EditorState => {
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
    return result.value.state;
  };
  const expectOnlyGaps = (state: EditorState) => {
    const grid = tableGrid(findBlock(state.doc, "t")!);
    expect(grid.ok && grid.value.problems.filter((problem) => problem.kind !== "gap")).toEqual([]);
  };

  it("keeps the text of a row inserted while its column was deleted, through the delete's undo", () => {
    const start = createState({ doc: docWith(anchoredTable([["a", "b"], ["c", "d"]])), selection: caretIn("pb") });
    const deleted = must(runCommand(start, "deleteColumn", undefined, ann));
    const row: Block = { id: "tr2", type: "table_row", children: [cell("x0", "c0", "B0"), cell("x1", "c1", "B important")] };
    const table = findBlock(deleted.doc, "t")!;
    const remote = must(applyTransaction(deleted, { ops: [{ type: "insert_block", parentId: "t", index: table.children!.length, block: row }], actor: bob, addToHistory: false }, { origin: "remote" }));
    const fixed = must(repairTables(remote));
    expect(allText(fixed.doc)).toContain("B important");
    expectOnlyGaps(fixed);
    const undone = must(undo(fixed, ann));
    expect(allText(undone.doc)).toContain("B important");
    expectOnlyGaps(must(repairTables(undone)));
  });

  it("repairs what two actors' undo leaves: a gap after deleteColumn / insertRowBefore / undo", () => {
    let state = createState({ doc: docWith(anchoredTable([["a", "b"], ["c", "d"]])), selection: caretIn("pb") });
    state = must(runCommand(state, "deleteColumn", undefined, ann));
    state = must(runCommand(state, "insertRowBefore", { cellId: "c" }, bob));
    state = must(undo(state, ann));
    const fixed = must(repairTables(state));
    expectOnlyGaps(fixed);
    for (const label of ["a", "b", "c", "d"]) expect(findBlock(fixed.doc, `p${label}`)).toBeDefined();
  });

  it("repairs what two actors' undo and redo leave: an orphan after insertRowAfter / insertColumnAfter / undo / undo / redo", () => {
    let state = createState({ doc: docWith(anchoredTable([["a", "b"], ["c", "d"]])), selection: caretIn("pd") });
    state = must(runCommand(state, "insertRowAfter", undefined, ann));
    state = must(runCommand(state, "insertColumnAfter", { cellId: "d" }, bob));
    state = must(undo(state, ann));
    state = must(undo(state, bob));
    state = must(redo(state, ann));
    const fixed = must(repairTables(state));
    expectOnlyGaps(fixed);
    expect(must(repairTables(fixed)).doc).toBe(fixed.doc);
  });
});

describe("repairTables on hostile documents", () => {
  const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
  const rowOf = (cells: Block[]): Doc => ({ blocks: [{ id: "t", type: "table", children: [{ id: "c0", type: "table_column" }, { id: "c1", type: "table_column" }, { id: "r", type: "table_row", children: cells }] }, paragraph("after")] });
  const timed = (doc: Doc) => {
    const state = createState({ doc });
    repairTables(state);
    const { ms, value: result } = timeFastest(() => repairTables(state));
    expect(ms).toBeLessThan(timeBudgetMs());
    return result;
  };

  it("stays within budget on many orphans and overlaps, and leaves a table past the cap alone", () => {
    // Cells holding text are kept, each in a column of its own here (one row): up to the column limit.
    const under = MAX_TABLE_COLUMNS - 2;
    const orphans = [cell("a", "c0"), cell("b", "c1"), ...Array.from({ length: under }, (_, i) => cell(`o${i}`, "gone", "x"))];
    const fixed = timed(rowOf(orphans));
    expect(fixed.ok && mustGrid(findBlock(fixed.value.state.doc, "t")!).cells.length).toBe(2 + under);
    const overlaps = [cell("a", "c0", "a", { colspan: 2 }), ...Array.from({ length: under }, (_, i) => cell(`v${i}`, "c1", "x"))];
    const merged = timed(rowOf(overlaps));
    expect(merged.ok && mustGrid(findBlock(merged.value.state.doc, "t")!).problems).toEqual([]);
    // One more would pass the column limit: the table is left as it is.
    const wide = timed(rowOf([...orphans, cell("o", "gone", "x")]));
    expect(wide.ok && wide.value.transaction.ops).toEqual([]);
    // Empty hidden cells are removed, up to MAX_REPAIRED_BLOCKS of them.
    const empty = timed(rowOf([cell("a", "c0"), cell("b", "c1"), ...Array.from({ length: MAX_REPAIRED_BLOCKS - 10 }, (_, i) => cell(`e${i}`, "gone", ""))]));
    expect(empty.ok && findBlock(empty.value.state.doc, "r")!.children!.length).toBe(2);
    const past = [cell("a", "c0"), cell("b", "c1"), ...Array.from({ length: 60_000 }, (_, i) => cell(`o${i}`, "gone", ""))];
    const skipped = timed(rowOf(past));
    expect(skipped.ok && skipped.value.transaction.ops).toEqual([]);
  });

  it("leaves a table with tens of thousands of orphans holding text alone, within budget (#688 review)", () => {
    const orphan = (id: string) => cell(id, "gone", "x");
    const unchanged = (doc: Doc) => {
      const result = timed(doc);
      expect(result.ok && result.value.transaction.ops).toEqual([]);
    };
    // One row, where each orphan needs a new column of its own.
    unchanged(rowOf([cell("a", "c0"), cell("b", "c1"), ...Array.from({ length: 32_000 }, (_, i) => orphan(`o${i}`))]));
    // Many rows, one orphan each.
    const rows = (count: number, cells: (r: number) => Block[]): Block[] => Array.from({ length: count }, (_, r) => ({ id: `r${r}`, type: "table_row", children: cells(r) }));
    const tableOf = (id: string, children: Block[]): Block => ({ id, type: "table", children: [{ id: `${id}c`, type: "table_column" }, ...children] });
    unchanged({ blocks: [tableOf("t", rows(16_000, (r) => [cell(`a${r}`, "tc"), orphan(`o${r}`)])), paragraph("after")] });
    // Many tables, each just under the cap on kept cells, whose orphans all reach the last row: no two share a new column.
    const reaching = (t: number): Block => tableOf(`t${t}`, rows(1, () => []).concat(Array.from({ length: 1_200 }, (_, r) => ({ id: `t${t}r${r}`, type: "table_row", children: [0, 1].map((i) => cell(`t${t}o${r}_${i}`, "gone", "x", { rowspan: 1_200 })) }))));
    unchanged({ blocks: [...Array.from({ length: 10 }, (_, t) => reaching(t)), paragraph("after")].map((block, t) => (block.type === "table" ? { ...block, children: block.children!.filter((child) => child.id !== "r0") } : { ...block, id: `after${t}` })) });
  });

  it("folds a few dozen captions, and leaves a table with many more as it is, within budget", () => {
    const withCaptions = (count: number, broken = false): Doc => {
      const captions: Block[] = Array.from({ length: count }, (_, i) => ({ id: `cap${i}`, type: "table_caption", content: [{ text: "x", ...(i % 2 ? { marks: [{ type: "bold" }] } : {}) }] }));
      const table = edit(anchoredTable([["a", "b"]]), (block) => (broken && block.id === "c1" ? null : block));
      return { blocks: [{ ...table, children: [...captions, ...table.children!] }, paragraph("after")] };
    };
    const folded = timed(withCaptions(64));
    expect(folded.ok && findBlock(folded.value.state.doc, "t")!.children!.filter((child) => child.type === "table_caption").length).toBe(1);
    expect(folded.ok && findBlock(folded.value.state.doc, "cap0")!.content!.length).toBe(64);
    const many = timed(withCaptions(MAX_REPAIRED_BLOCKS - 10));
    expect(many.ok && many.value.transaction.ops).toEqual([]);
    // Cells are still repaired (b, whose column is gone, is shown in a new one); the captions stay.
    const brokenMany = timed(withCaptions(MAX_REPAIRED_BLOCKS - 10, true));
    expect(brokenMany.ok && mustGrid(findBlock(brokenMany.value.state.doc, "t")!).placeOfCell("b")).toBeDefined();
    expect(brokenMany.ok && findBlock(brokenMany.value.state.doc, "cap1")).toBeDefined();
  });

  it("leaves a large table with nothing to repair alone, instead of anchoring all of it", () => {
    const table = positionalTable(Array.from({ length: 100 }, (_, r) => Array.from({ length: 1000 }, (_, c) => `x${r}_${c}`)));
    const result = timed({ blocks: [table, paragraph("after")] });
    expect(result.ok && result.value.transaction.ops).toEqual([]);
  });

  it("walks a container with more children than a call takes arguments", () => {
    const wide: Doc = { blocks: [{ id: "q", type: "blockquote", children: Array.from({ length: 130_000 }, (_, i) => paragraph(`p${i}`)) }] };
    const result = timed(wide);
    expect(result.ok && result.value.transaction.ops).toEqual([]);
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
