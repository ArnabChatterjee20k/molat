// Tables written as rows of cell labels, for tests. "a" is a cell holding the text "a";
// "a/c2" spans two columns, "a/r2" two rows, "a/c2r3" both. Rendered back the same way:
// each slot shows the label of the cell covering it, "." for an empty cell, "_" for a gap.
import { expect } from "vitest";
import { findBlock, tableGrid } from "../src/index.ts";
import type { Block, Doc, TableGrid } from "../src/index.ts";

interface CellSpec {
  readonly label: string;
  readonly colspan: number;
  readonly rowspan: number;
}

function cellSpec(text: string): CellSpec {
  const [label, spans = ""] = text.split("/");
  const colspan = Number(/c(\d+)/.exec(spans)?.[1] ?? 1);
  const rowspan = Number(/r(\d+)/.exec(spans)?.[1] ?? 1);
  return { label: label!, colspan, rowspan };
}

function cellBlock(spec: CellSpec, column: string | null): Block {
  const attrs: Record<string, string | number> = {};
  if (column !== null) attrs.column = column;
  if (spec.colspan > 1) attrs.colspan = spec.colspan;
  if (spec.rowspan > 1) attrs.rowspan = spec.rowspan;
  return {
    id: spec.label,
    type: "table_cell",
    ...(Object.keys(attrs).length ? { attrs } : {}),
    children: [{ id: `p${spec.label}`, type: "paragraph", content: [{ text: spec.label }] }],
  };
}

/** A table with id "t" written without column blocks: cells are placed by position. */
export function positionalTable(rows: readonly (readonly string[])[], id = "t"): Block {
  return { id, type: "table", children: rows.map((row, r) => ({ id: `${id}r${r}`, type: "table_row", children: row.map((text) => cellBlock(cellSpec(text), null)) })) };
}

/** A table with id "t", column blocks "c0", "c1", … and every cell naming its column. */
export function anchoredTable(rows: readonly (readonly string[])[], id = "t"): Block {
  const positional = positionalTable(rows, id);
  const grid = mustGrid(positional);
  const columns: Block[] = Array.from({ length: grid.columnCount }, (_, c) => ({ id: `c${c}`, type: "table_column" }));
  return {
    id,
    type: "table",
    children: [
      ...columns,
      ...grid.rows.map((row, r) => ({
        ...row,
        children: rows[r]!.map((text) => {
          const spec = cellSpec(text);
          return cellBlock(spec, columns[grid.placeOfCell(spec.label)!.column]!.id);
        }),
      })),
    ],
  };
}

/** A doc holding a table between two paragraphs. */
export function docWith(table: Block): Doc {
  return {
    blocks: [
      { id: "above", type: "paragraph", content: [{ text: "above" }] },
      table,
      { id: "below", type: "paragraph", content: [{ text: "below" }] },
    ],
  };
}

export function mustGrid(table: Block): TableGrid {
  const grid = tableGrid(table);
  if (!grid.ok) throw new Error(`${grid.error.code}: ${grid.error.message}`);
  return grid.value;
}

function labelOf(cell: Block): string {
  const text = cell.children?.[0]?.content?.map((inline) => ("text" in inline ? inline.text : "")).join("") ?? "";
  return text || ".";
}

/** The table as rows of slot labels. */
export function layout(doc: Doc, tableId = "t"): string[] {
  const table = findBlock(doc, tableId);
  if (!table) return [];
  const grid = mustGrid(table);
  return grid.rows.map((_, r) => Array.from({ length: grid.columnCount }, (_, c) => {
    const cell = grid.cellAt(r, c);
    return cell ? labelOf(cell.block) : "_";
  }).join(" "));
}

/**
 * Checks that a table is well-formed and anchored: every slot covered by exactly one cell, every
 * column a table_column block, every cell naming the column it starts in, cells kept in column order.
 */
export function expectWellFormed(table: Block): void {
  const grid = mustGrid(table);
  expect(grid.problems).toEqual([]);
  expect(grid.isAnchored).toBe(true);
  expect(grid.columnCount).toBeGreaterThan(0);
  expect(grid.columns.length).toBe(grid.columnCount);
  expect(grid.rows.length).toBeGreaterThan(0);
  for (const cell of grid.cells) expect(cell.block.attrs?.column).toBe(grid.columns[cell.column]!.id);
  for (const row of grid.rows) {
    const columns = row.children!.map((child) => grid.placeOfCell(child.id)!.column);
    expect(columns).toEqual([...columns].sort((a, b) => a - b));
  }
  // Every row covers every column exactly once, counting spans from rows above.
  const covered = grid.rows.map(() => 0);
  for (const cell of grid.cells) for (let r = cell.row; r < cell.row + cell.rowspan; r++) covered[r]! += cell.colspan;
  expect(covered).toEqual(grid.rows.map(() => grid.columnCount));
}
