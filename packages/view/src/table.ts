// What the view needs to know about tables: their grids (cached per block, since blocks are
// immutable), where gaps are, which cell holds a block, and which cells a selection covers.
import { isTableCellType, tableGrid } from "@molat/engine";
import type { Block, BlockId, GridCell, Result, TableGrid } from "@molat/engine";

const grids = new WeakMap<Block, Result<TableGrid>>();

/** The grid of a table block; read once per block object. Fails like tableGrid (too_large on hostile tables). */
export function gridOf(table: Block): Result<TableGrid> {
  let grid = grids.get(table);
  if (!grid) {
    grid = tableGrid(table);
    grids.set(table, grid);
  }
  return grid;
}

/** A run of empty slots in one row, drawn as one placeholder cell. */
export interface GapRun {
  readonly column: number;
  readonly span: number;
}

/** How a grid is drawn: each row's index, and the runs of gaps in each row. */
export interface TableLayout {
  readonly grid: TableGrid;
  readonly rowIndex: ReadonlyMap<BlockId, number>;
  readonly gaps: ReadonlyMap<number, readonly GapRun[]>;
}

const layouts = new WeakMap<TableGrid, TableLayout>();

/**
 * The layout of a grid. Adjacent gaps in a row share one placeholder, so the placeholders are at
 * most one more than the cells in each row, whatever the table's width.
 */
export function layoutOf(grid: TableGrid): TableLayout {
  let layout = layouts.get(grid);
  if (layout) return layout;
  const rowIndex = new Map<BlockId, number>();
  grid.rows.forEach((row, r) => rowIndex.set(row.id, r));
  const columnsByRow = new Map<number, number[]>();
  for (const problem of grid.problems) {
    if (problem.kind !== "gap") continue;
    let columns = columnsByRow.get(problem.row);
    if (!columns) columnsByRow.set(problem.row, (columns = []));
    columns.push(problem.column);
  }
  const gaps = new Map<number, GapRun[]>();
  for (const [row, columns] of columnsByRow) {
    columns.sort((a, b) => a - b);
    const runs: GapRun[] = [];
    for (const column of columns) {
      const last = runs[runs.length - 1];
      if (last && last.column + last.span === column) runs[runs.length - 1] = { column: last.column, span: last.span + 1 };
      else runs.push({ column, span: 1 });
    }
    gaps.set(row, runs);
  }
  layout = { grid, rowIndex, gaps };
  layouts.set(grid, layout);
  return layout;
}

/** A cell shown in a table, with the table and its grid. */
export interface CellPlace {
  readonly table: Block;
  readonly grid: TableGrid;
  readonly place: GridCell;
}

/** Finds the block with an id among what's rendered: the view passes its tree's lookup. */
export type BlockLookup = (id: BlockId) => { readonly block: Block; readonly dom: HTMLElement } | undefined;

/**
 * The cells holding a block, innermost first (a table can sit in a cell), each in its table's
 * grid. Walks the rendered DOM up from the block. Cells a grid doesn't show are skipped.
 */
export function cellsAround(lookup: BlockLookup, root: HTMLElement, id: BlockId, blockAttr: string): CellPlace[] {
  const found: CellPlace[] = [];
  const start = lookup(id)?.dom;
  let cell: Block | null = null;
  for (let n: Node | null = start ?? null; n && n !== root; n = n.parentNode) {
    if (n.nodeType !== 1) continue;
    const blockId = (n as Element).getAttribute(blockAttr);
    const entry = blockId === null ? undefined : lookup(blockId);
    if (!entry || entry.dom !== n) continue;
    if (isTableCellType(entry.block.type)) cell = entry.block;
    else if (entry.block.type === "table" && cell) {
      const grid = gridOf(entry.block);
      const place = grid.ok ? grid.value.placeOfCell(cell.id) : undefined;
      if (grid.ok && place) found.push({ table: entry.block, grid: grid.value, place });
      cell = null;
    }
  }
  return found;
}

/** Passes over the grid growing a rectangle until no cell sticks out of it. Merges this deep are rare; past it the rectangle stays as grown. */
const MAX_GROW_PASSES = 16;

/**
 * The cells a rectangle from one cell to another covers, grown so no merged cell sticks out of it,
 * in reading order: what dragging or Shift+arrows from `anchor` to `head` selects.
 */
export function cellsBetween(grid: TableGrid, anchor: GridCell, head: GridCell): BlockId[] {
  let top = Math.min(anchor.row, head.row);
  let left = Math.min(anchor.column, head.column);
  let bottom = Math.max(anchor.row + anchor.rowspan, head.row + head.rowspan) - 1;
  let right = Math.max(anchor.column + anchor.colspan, head.column + head.colspan) - 1;
  const meets = (cell: GridCell) => cell.row <= bottom && cell.row + cell.rowspan - 1 >= top && cell.column <= right && cell.column + cell.colspan - 1 >= left;
  for (let pass = 0; pass < MAX_GROW_PASSES; pass++) {
    let isGrown = false;
    for (const cell of grid.cells) {
      if (!meets(cell)) continue;
      const t = Math.min(top, cell.row);
      const l = Math.min(left, cell.column);
      const b = Math.max(bottom, cell.row + cell.rowspan - 1);
      const r = Math.max(right, cell.column + cell.colspan - 1);
      if (t !== top || l !== left || b !== bottom || r !== right) {
        [top, left, bottom, right] = [t, l, b, r];
        isGrown = true;
      }
    }
    if (!isGrown) break;
  }
  return grid.cells.filter(meets).map((cell) => cell.block.id);
}

/** A place in a table's grid. */
export interface GridSlot {
  readonly row: number;
  readonly column: number;
}

/** The next empty slot from a cell in reading order, when it comes before the next cell; else null. */
export function gapBeside(grid: TableGrid, from: GridCell, isForward: boolean): GridSlot | null {
  const step = isForward ? 1 : -1;
  let [row, column] = [from.row, from.column + step];
  while (row >= 0 && row < grid.rows.length) {
    for (; column >= 0 && column < grid.columnCount; column += step) {
      const cell = grid.cellAt(row, column);
      if (!cell) return { row, column };
      if (cell !== from && cell.row === row && cell.column === column) return null;
    }
    row += step;
    column = isForward ? 0 : grid.columnCount - 1;
  }
  return null;
}

export type Direction = "up" | "down" | "left" | "right";

/** The next cell from `from` in a direction, stepping over gaps; null at the table's edge. */
export function cellToward(grid: TableGrid, from: GridCell, direction: Direction): GridCell | null {
  const vertical = direction === "up" || direction === "down";
  const step = direction === "up" || direction === "left" ? -1 : 1;
  let row = direction === "down" ? from.row + from.rowspan : direction === "up" ? from.row - 1 : from.row;
  let column = direction === "right" ? from.column + from.colspan : direction === "left" ? from.column - 1 : from.column;
  while (row >= 0 && row < grid.rows.length && column >= 0 && column < grid.columnCount) {
    const cell = grid.cellAt(row, column);
    if (cell && cell !== from) return cell;
    if (vertical) row += step;
    else column += step;
  }
  return null;
}

/** The first and last text blocks in a block, depth first. */
export function textEnds(block: Block): { first: Block; last: Block } | null {
  let first: Block | undefined;
  let last: Block | undefined;
  const stack: Block[] = [block];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.content !== undefined) {
      first ??= current;
      last = current;
      continue;
    }
    const children = current.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return first && last ? { first, last } : null;
}
