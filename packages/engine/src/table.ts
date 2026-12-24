import { ownValue } from "./json.ts";
import type { Block, BlockId } from "./model.ts";
import type { Result } from "./operation.ts";
import { fail, ok } from "./result.ts";

/** Most columns a table may have. Wider tables fail with "too_large". */
export const MAX_TABLE_COLUMNS = 1000;
/** Most grid slots (rows × columns) reading one table may visit. Larger tables fail with "too_large". */
export const MAX_TABLE_SLOTS = 1_000_000;

const cellTypes: ReadonlySet<string> = new Set(["table_cell", "table_header"]);

/** Whether a block type is a table cell (`table_cell`, or `table_header` for a header cell). */
export function isTableCellType(type: string): boolean {
  return cellTypes.has(type);
}

const structureTypes: ReadonlySet<string> = new Set(["table", "table_caption", "table_column", "table_row", "table_cell", "table_header"]);

/** Whether a block type is part of a table's structure, which text commands never create, split, merge or move. */
export function isTableStructureType(type: string): boolean {
  return structureTypes.has(type);
}

/** A cell shown in a table's grid: where it starts and how many rows and columns it covers. */
export interface GridCell {
  readonly block: Block;
  readonly row: number;
  readonly column: number;
  /** Clipped to the table: a span past the last row or column covers up to it. */
  readonly rowspan: number;
  readonly colspan: number;
}

/**
 * Something in a table that keeps it from being well-formed. Commands never make one in a
 * well-formed table; concurrent edits can, and repair or a later edit fixes it.
 * - orphan: the cell names a column that doesn't exist (deleted while the row was inserted).
 * - overlap: part of the cell's area is already covered by an earlier cell (top, then left, wins).
 * - outside: a cell without a column would start past the last column.
 * - gap: no cell covers this slot (a row inserted while a column was inserted).
 */
export type TableProblem =
  | { readonly kind: "orphan" | "overlap" | "outside"; readonly cellId: BlockId }
  | { readonly kind: "gap"; readonly row: number; readonly column: number };

/** What a table block means: its columns, rows and which cell covers each slot. */
export interface TableGrid {
  readonly caption: Block | null;
  /** The table's `table_column` blocks in order. Empty for a table written without them, whose columns are implicit. */
  readonly columns: readonly Block[];
  readonly columnCount: number;
  readonly rows: readonly Block[];
  /** Cells shown in the grid, in row order, then column order. */
  readonly cells: readonly GridCell[];
  /** Empty when the table is well-formed: every slot is covered by exactly one cell. */
  readonly problems: readonly TableProblem[];
  /** Whether the table has column blocks and every shown cell names its column. */
  readonly isAnchored: boolean;
  /** The cell covering a slot, or null for a gap or a slot outside the table. */
  cellAt(row: number, column: number): GridCell | null;
  /** Where a cell sits, or undefined when it isn't shown (not a cell of this table, or a problem). */
  placeOfCell(id: BlockId): GridCell | undefined;
}

function spanOf(value: unknown): number {
  return Number.isInteger(value) && (value as number) >= 1 ? (value as number) : 1;
}

function tooLarge(): Result<never> {
  return fail("too_large", `A table may have at most ${MAX_TABLE_COLUMNS} columns and ${MAX_TABLE_SLOTS} cells, counting spans.`, "Split the table into smaller tables.");
}

/**
 * Reads a table block into its grid. A cell starts in the column its `column` attr names; a cell
 * without one (a table written before columns existed) takes the next free slot in its row, after
 * cells from rows above that span into it. Work is linear in the grid and capped (MAX_TABLE_SLOTS).
 * Fails with "not_a_table" or "too_large".
 */
export function tableGrid(table: Block): Result<TableGrid> {
  if (table.type !== "table") return fail("not_a_table", `Block "${table.id}" is a ${table.type}, not a table.`, "Pass a table block.");
  let caption: Block | null = null;
  const columns: Block[] = [];
  const rows: Block[] = [];
  for (const child of table.children ?? []) {
    if (child.type === "table_column") columns.push(child);
    else if (child.type === "table_row") rows.push(child);
    else if (child.type === "table_caption" && caption === null) caption = child;
  }
  if (columns.length > MAX_TABLE_COLUMNS) return tooLarge();
  if (rows.length * columns.length > MAX_TABLE_SLOTS) return tooLarge();
  const columnIndex = new Map<BlockId, number>();
  columns.forEach((column, index) => {
    if (!columnIndex.has(column.id)) columnIndex.set(column.id, index);
  });
  const limit = columns.length > 0 ? columns.length : MAX_TABLE_COLUMNS;
  const slots: (GridCell | undefined)[][] = rows.map(() => []);
  const cells: GridCell[] = [];
  const problems: TableProblem[] = [];
  let width = 0;
  let work = 0;
  let isAnchored = columns.length > 0;

  for (let r = 0; r < rows.length; r++) {
    const own = slots[r]!;
    let cursor = 0;
    for (const cell of rows[r]!.children ?? []) {
      if (!cellTypes.has(cell.type)) continue;
      const anchor = ownValue(cell.attrs, "column");
      let start: number;
      if (typeof anchor === "string") {
        const index = columnIndex.get(anchor);
        if (index === undefined) {
          // Counted like a slot, so a row of countless orphans is capped too.
          if (++work > MAX_TABLE_SLOTS) return tooLarge();
          problems.push({ kind: "orphan", cellId: cell.id });
          continue;
        }
        start = index;
      } else {
        isAnchored = false;
        start = cursor;
        while (start < limit && own[start] !== undefined) start++;
        work += start - cursor + 1;
        if (work > MAX_TABLE_SLOTS) return tooLarge();
        if (start >= limit) {
          problems.push({ kind: "outside", cellId: cell.id });
          continue;
        }
      }
      const colspan = Math.min(spanOf(ownValue(cell.attrs, "colspan")), limit - start);
      const rowspan = Math.min(spanOf(ownValue(cell.attrs, "rowspan")), rows.length - r);
      work += colspan * rowspan;
      if (work > MAX_TABLE_SLOTS) return tooLarge();
      let isCovered = false;
      for (let rr = r; rr < r + rowspan && !isCovered; rr++) {
        for (let cc = start; cc < start + colspan; cc++) {
          if (slots[rr]![cc] !== undefined) {
            isCovered = true;
            break;
          }
        }
      }
      if (isCovered) {
        problems.push({ kind: "overlap", cellId: cell.id });
        continue;
      }
      const placed: GridCell = { block: cell, row: r, column: start, rowspan, colspan };
      for (let rr = r; rr < r + rowspan; rr++) for (let cc = start; cc < start + colspan; cc++) slots[rr]![cc] = placed;
      cells.push(placed);
      cursor = start + colspan;
      width = Math.max(width, cursor);
    }
  }

  const columnCount = columns.length > 0 ? columns.length : width;
  if (rows.length * columnCount > MAX_TABLE_SLOTS) return tooLarge();
  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < columnCount; c++) if (slots[r]![c] === undefined) problems.push({ kind: "gap", row: r, column: c });
  }
  cells.sort((a, b) => a.row - b.row || a.column - b.column);
  const byId = new Map<BlockId, GridCell>();
  for (const cell of cells) byId.set(cell.block.id, cell);
  return ok({
    caption,
    columns,
    columnCount,
    rows,
    cells,
    problems,
    isAnchored,
    cellAt: (row, column) => (column >= 0 && column < columnCount ? (slots[row]?.[column] ?? null) : null),
    placeOfCell: (id) => byId.get(id),
  });
}

/**
 * The children of a copy of `source` whose blocks have new ids: `children` as given, except that in a table each
 * cell's `column` names the copy of the column it named. Whatever gives a block's children new ids passes them through
 * here, or the table's cells belong to no column of it. `children` are the copies of `source.children`, in the same order.
 * A cell naming a column the table doesn't have loses the attr, so it takes the next free slot.
 */
export function withOwnColumns(source: Block, children: readonly Block[]): readonly Block[] {
  if (source.type !== "table") return children;
  const columnIds = new Map<string, BlockId>();
  (source.children ?? []).forEach((child, i) => {
    // The first of two columns with one id is the one a table's grid uses.
    if (child.type === "table_column" && !columnIds.has(child.id)) columnIds.set(child.id, children[i]!.id);
  });
  if (columnIds.size === 0) return children;
  const retarget = (cell: Block): Block => {
    const old = cell.attrs?.column;
    if (old === undefined) return cell;
    const next = typeof old === "string" ? columnIds.get(old) : undefined;
    // The attrs keep their order, so the cell is written as the one it was copied from.
    if (next !== undefined) return { ...cell, attrs: { ...cell.attrs, column: next } };
    const { column: _dropped, ...rest } = cell.attrs!;
    return { ...cell, attrs: rest };
  };
  return children.map((child) => (child.type === "table_row" && child.children ? { ...child, children: child.children.map(retarget) } : child));
}
