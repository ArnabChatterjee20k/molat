// Commands that insert a table and insert or delete its rows and columns. See tableGrid for what a table means.
import { createBlockId } from "./block-id.ts";
import { abort, badArgs, block, notApplicable, step, view } from "./command-draft.ts";
import { blockOf, firstTextIn, placeOf } from "./doc-index.ts";
import { ownValue } from "./json.ts";
import type { Attrs, Block, BlockId, JsonValue, Point } from "./model.ts";
import { caret } from "./selection.ts";
import { isIdTaken } from "./state.ts";
import type { Draft } from "./state.ts";
import { isTableCellType, MAX_TABLE_COLUMNS, tableGrid } from "./table.ts";
import type { GridCell, TableGrid } from "./table.ts";

/** Most cells `insertTable` creates at once. */
export const MAX_INSERTED_TABLE_CELLS = 10_000;

type Side = "before" | "after";

interface CellTarget {
  readonly tableId: BlockId;
  readonly cellId: BlockId;
}

function parentOf(d: Draft, id: BlockId): BlockId | null {
  return placeOf(view(d), id)?.parentId ?? null;
}

/** Block ids not used in the doc nor earlier in this command. */
function idSource(d: Draft): () => BlockId {
  const used = new Set<BlockId>();
  return () => {
    const id = createBlockId((candidate) => used.has(candidate) || isIdTaken(d, candidate));
    used.add(id);
    return id;
  };
}

function emptyCell(d: Draft, newId: () => BlockId, columnId: BlockId, isHeaderCell = false): Block {
  return { id: newId(), type: isHeaderCell ? "table_header" : "table_cell", attrs: { column: columnId }, children: [{ id: newId(), type: d.state.schema.defaultBlock, content: [] }] };
}

/** Changes some attrs of a block, leaving the others as they are. A value equal to `defaults` is dropped. */
function patchAttrs(d: Draft, id: BlockId, patch: Readonly<Record<string, JsonValue>>, defaults: Readonly<Record<string, JsonValue>> = {}): void {
  const attrs: Record<string, JsonValue> = { ...(block(d, id).attrs ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (ownValue(defaults, key) === value) delete attrs[key];
    else attrs[key] = value;
  }
  step(d, { type: "set_block", blockId: id, attrs: attrs as Attrs });
}

const spanDefaults = { colspan: 1, rowspan: 1 };

function isHeader(target: Block | undefined): boolean {
  return ownValue(target?.attrs, "header") === true;
}

/**
 * Which rows (or columns) are header lines: flagged, or every cell starting in them is a header
 * cell, as tables read from HTML or Markdown are. One pass over the grid.
 */
function headerLines(grid: TableGrid, axis: "row" | "column"): boolean[] {
  const lines = axis === "row" ? grid.rows : grid.columns;
  const count = axis === "row" ? grid.rows.length : grid.columnCount;
  const flagged = Array.from({ length: count }, (_, i) => isHeader(lines[i]));
  const allHeaders = new Array<boolean | undefined>(count);
  for (const cell of grid.cells) {
    const i = cell[axis];
    allHeaders[i] = (allHeaders[i] ?? true) && cell.block.type === "table_header";
  }
  return flagged.map((isFlagged, i) => isFlagged || allHeaders[i] === true);
}

/**
 * Whether a new cell between `neighbours` (the cells on either side of the new row or column, null
 * past the table's edge) is a header cell because they are: header cells that aren't headers only
 * because their own row (for a new row) or column (for a new column) is a header line.
 */
function neighboursMakeHeader(neighbours: readonly (GridCell | null)[], isOwnLineHeader: (cell: GridCell) => boolean): boolean {
  const present = neighbours.filter((cell): cell is GridCell => cell !== null);
  return present.length > 0 && present.every((cell) => cell.block.type === "table_header" && !isOwnLineHeader(cell));
}

function cellIdArg(command: string, args: Record<string, unknown>): BlockId | undefined {
  const id = args.cellId;
  if (id === undefined) return undefined;
  if (typeof id !== "string") return badArgs(command, "cellId must be a block id.", "Pass the id of a table cell, or leave it out to use the selection.");
  return id;
}

/** The block the command starts from: `args.cellId`, else the selection's head. */
function startBlock(d: Draft, command: string, args: Record<string, unknown>): BlockId | null {
  const id = cellIdArg(command, args);
  if (id !== undefined) {
    if (!blockOf(view(d), id)) return abort("block_not_found", `No block with id "${id}".`);
    return id;
  }
  const selection = d.selection;
  if (!selection) return null;
  return (selection.kind === "text" ? selection.head.blockId : selection.blockIds[0]) ?? null;
}

/** The nearest table cell at or around the start block. */
function targetCell(d: Draft, command: string, args: Record<string, unknown>): CellTarget {
  for (let id = startBlock(d, command, args); id !== null; id = parentOf(d, id)) {
    if (!isTableCellType(block(d, id).type)) continue;
    const rowId = parentOf(d, id);
    const tableId = rowId === null ? null : parentOf(d, rowId);
    if (rowId !== null && tableId !== null && block(d, rowId).type === "table_row" && block(d, tableId).type === "table") return { tableId, cellId: id };
  }
  return notApplicable("The selection is not in a table cell.", "Put the caret in a cell, or pass cellId.");
}

function gridOf(d: Draft, tableId: BlockId): TableGrid {
  const grid = tableGrid(block(d, tableId));
  if (!grid.ok) return abort(grid.error.code, grid.error.message, grid.error.fix);
  return grid.value;
}

/**
 * The table's grid, after giving it column blocks and naming each cell's column if it was written
 * without them. Column ids come from the table id, so two replicas anchoring one table write the same blocks.
 */
function anchoredGrid(d: Draft, tableId: BlockId): TableGrid {
  const grid = gridOf(d, tableId);
  if (grid.isAnchored) return grid;
  if (grid.columnCount === 0) return notApplicable("The table has no cells.");
  const opsBefore = d.run.applied.length;
  let columns = grid.columns;
  if (columns.length === 0) {
    const children = block(d, tableId).children!;
    const firstRow = children.findIndex((child) => child.type === "table_row");
    const index = firstRow < 0 ? children.length : firstRow;
    const ids: BlockId[] = [];
    // A taken id gets a counter, never a random id: replicas anchoring the same table at once must write the same blocks.
    let suffix = 0;
    for (let c = 0; c < grid.columnCount; c++) {
      let id = `${tableId}c${c}`;
      while (isIdTaken(d, id)) id = `${tableId}c${c}.${++suffix}`;
      step(d, { type: "insert_block", parentId: tableId, index: index + c, block: { id, type: "table_column" } });
      ids.push(id);
    }
    columns = ids.map((id) => block(d, id));
  }
  for (const cell of grid.cells) {
    const columnId = columns[cell.column]!.id;
    if (ownValue(cell.block.attrs, "column") !== columnId) patchAttrs(d, cell.block.id, { column: columnId });
  }
  // Anchoring keeps the table's meaning, so undo leaves it: other actors may have built on the columns since.
  if (opsBefore === 0) d.unrecordedOps = d.run.applied.length;
  return gridOf(d, tableId);
}

function shownCell(grid: TableGrid, cellId: BlockId): GridCell {
  const placed = grid.placeOfCell(cellId);
  if (!placed) return notApplicable("This cell isn't shown in its table (it overlaps another cell or its column is gone).");
  return placed;
}

function caretIn(d: Draft, target: Block | undefined): void {
  const text = target ? firstTextIn(target) : undefined;
  if (text) d.selection = caret({ blockId: text.id, offset: 0 });
}

/** Caret into the cell at a slot of the table as it is now, clamped to the grid. */
function caretAtSlot(d: Draft, tableId: BlockId, row: number, column: number): void {
  const grid = gridOf(d, tableId);
  const cell = grid.cellAt(Math.min(row, grid.rows.length - 1), Math.min(column, grid.columnCount - 1));
  caretIn(d, cell?.block);
}

function indexIn(d: Draft, parentId: BlockId, id: BlockId): number {
  return block(d, parentId).children!.findIndex((child) => child.id === id);
}

/** Where a cell starting at `column` goes among a row's children, keeping shown cells in column order. */
function cellIndex(d: Draft, grid: TableGrid, rowId: BlockId, column: number): number {
  const children = block(d, rowId).children!;
  const index = children.findIndex((child) => (grid.placeOfCell(child.id)?.column ?? -1) >= column);
  return index < 0 ? children.length : index;
}

function insertRow(d: Draft, args: Record<string, unknown>, side: Side): void {
  const command = side === "before" ? "insertRowBefore" : "insertRowAfter";
  const target = targetCell(d, command, args);
  const grid = anchoredGrid(d, target.tableId);
  const placed = shownCell(grid, target.cellId);
  const boundary = side === "before" ? placed.row : placed.row + placed.rowspan;
  const newId = idSource(d);
  const headerRows = headerLines(grid, "row");
  const cellsAreHeaders = headerRows[boundary - 1] === true && headerRows[boundary] === true;
  const isRowHeader = (cell: GridCell): boolean => headerRows[cell.row] === true;
  const cells: Block[] = [];
  const grown: GridCell[] = [];
  let caretCell: Block | undefined;
  for (let c = 0; c < grid.columnCount; ) {
    const above = boundary > 0 ? grid.cellAt(boundary - 1, c) : null;
    const below = grid.cellAt(boundary, c);
    if (above && above === below) {
      grown.push(above);
      c = above.column + above.colspan;
      continue;
    }
    const isHeaderCell = cellsAreHeaders || isHeader(grid.columns[c]) || neighboursMakeHeader([above, below], isRowHeader);
    const cell = emptyCell(d, newId, grid.columns[c]!.id, isHeaderCell);
    if (c === placed.column) caretCell = cell;
    cells.push(cell);
    c++;
  }
  if (cells.length === 0) return notApplicable("Every column has a cell spanning across this row boundary.", "Split a merged cell first.");
  for (const cell of grown) patchAttrs(d, cell.block.id, { rowspan: cell.rowspan + 1 }, spanDefaults);
  const rowIsHeader = boundary > 0 && boundary < grid.rows.length && isHeader(grid.rows[boundary - 1]) && isHeader(grid.rows[boundary]);
  const index = boundary < grid.rows.length ? indexIn(d, target.tableId, grid.rows[boundary]!.id) : indexIn(d, target.tableId, grid.rows.at(-1)!.id) + 1;
  const row: Block = { id: newId(), type: "table_row", ...(rowIsHeader ? { attrs: { header: true } } : {}), children: cells };
  step(d, { type: "insert_block", parentId: target.tableId, index, block: row });
  caretIn(d, caretCell ?? cells[0]);
}

function insertColumn(d: Draft, args: Record<string, unknown>, side: Side): void {
  const command = side === "before" ? "insertColumnBefore" : "insertColumnAfter";
  const target = targetCell(d, command, args);
  const grid = anchoredGrid(d, target.tableId);
  if (grid.columnCount >= MAX_TABLE_COLUMNS) return notApplicable(`A table may have at most ${MAX_TABLE_COLUMNS} columns.`);
  const placed = shownCell(grid, target.cellId);
  const boundary = side === "before" ? placed.column : placed.column + placed.colspan;
  const newId = idSource(d);
  const columnIsHeader = boundary > 0 && boundary < grid.columnCount && isHeader(grid.columns[boundary - 1]) && isHeader(grid.columns[boundary]);
  const columnId = newId();
  const columnIndex = boundary < grid.columnCount ? indexIn(d, target.tableId, grid.columns[boundary]!.id) : indexIn(d, target.tableId, grid.columns.at(-1)!.id) + 1;
  step(d, { type: "insert_block", parentId: target.tableId, index: columnIndex, block: { id: columnId, type: "table_column", ...(columnIsHeader ? { attrs: { header: true } } : {}) } });
  const headerColumns = headerLines(grid, "column");
  const cellsAreHeaders = headerColumns[boundary - 1] === true && headerColumns[boundary] === true;
  const isColumnHeader = (cell: GridCell): boolean => headerColumns[cell.column] === true;
  let caretCell: Block | undefined;
  for (let r = 0; r < grid.rows.length; r++) {
    const left = boundary > 0 ? grid.cellAt(r, boundary - 1) : null;
    const right = grid.cellAt(r, boundary);
    if (left && left === right) {
      if (left.row === r) patchAttrs(d, left.block.id, { colspan: left.colspan + 1 }, spanDefaults);
      continue;
    }
    const rowId = grid.rows[r]!.id;
    const isHeaderCell = cellsAreHeaders || isHeader(grid.rows[r]) || neighboursMakeHeader([left, right], isColumnHeader);
    const cell = emptyCell(d, newId, columnId, isHeaderCell);
    step(d, { type: "insert_block", parentId: rowId, index: cellIndex(d, grid, rowId, boundary), block: cell });
    if (r === placed.row) caretCell = cell;
  }
  caretIn(d, caretCell);
}

function deleteRowCommand(d: Draft, args: Record<string, unknown>): void {
  const target = targetCell(d, "deleteRow", args);
  const grid = anchoredGrid(d, target.tableId);
  const placed = shownCell(grid, target.cellId);
  if (grid.rows.length === 1) return removeTable(d, target.tableId);
  const r = placed.row;
  for (const cell of grid.cells) {
    if (cell.row < r && cell.row + cell.rowspan > r) patchAttrs(d, cell.block.id, { rowspan: cell.rowspan - 1 }, spanDefaults);
  }
  // Cells that start in the row and continue below move down into the next row.
  const nextRowId = grid.rows[r + 1]?.id;
  for (const cell of grid.cells) {
    if (cell.row !== r || cell.rowspan === 1 || nextRowId === undefined) continue;
    step(d, { type: "move_block", blockId: cell.block.id, parentId: nextRowId, index: cellIndex(d, grid, nextRowId, cell.column) });
    patchAttrs(d, cell.block.id, { rowspan: cell.rowspan - 1 }, spanDefaults);
  }
  step(d, { type: "remove_block", blockId: grid.rows[r]!.id });
  caretAtSlot(d, target.tableId, r, placed.column);
}

function deleteColumnCommand(d: Draft, args: Record<string, unknown>): void {
  const target = targetCell(d, "deleteColumn", args);
  const grid = anchoredGrid(d, target.tableId);
  const placed = shownCell(grid, target.cellId);
  if (grid.columnCount === 1) return removeTable(d, target.tableId);
  const c = placed.column;
  const patches = new Map<BlockId, Record<string, JsonValue>>();
  const removed = new Set<BlockId>();
  for (const cell of grid.cells) {
    if (cell.column < c && cell.column + cell.colspan > c) patches.set(cell.block.id, { colspan: cell.colspan - 1 });
    else if (cell.column === c && cell.colspan > 1) patches.set(cell.block.id, { column: grid.columns[c + 1]!.id, colspan: cell.colspan - 1 });
    else if (cell.column === c) removed.add(cell.block.id);
  }
  // A row whose only own cells were in the column goes too; cells spanning across it get shorter.
  const emptyRows = grid.rows.map((row) => row.children!.every((child) => removed.has(child.id)));
  if (emptyRows.every(Boolean)) return removeTable(d, target.tableId);
  for (const cell of grid.cells) {
    if (removed.has(cell.block.id)) continue;
    let lost = 0;
    for (let rr = cell.row + 1; rr < cell.row + cell.rowspan; rr++) if (emptyRows[rr]) lost++;
    if (lost > 0) patches.set(cell.block.id, { ...patches.get(cell.block.id), rowspan: cell.rowspan - lost });
  }
  for (const [id, patch] of patches) patchAttrs(d, id, patch, spanDefaults);
  for (const id of removed) step(d, { type: "remove_block", blockId: id });
  grid.rows.forEach((row, rr) => {
    if (emptyRows[rr]) step(d, { type: "remove_block", blockId: row.id });
  });
  step(d, { type: "remove_block", blockId: grid.columns[c]!.id });
  caretAtSlot(d, target.tableId, placed.row - emptyRows.slice(0, placed.row).filter(Boolean).length, c);
}

/** Replaces a table with an empty text block and puts the caret there. */
function removeTable(d: Draft, tableId: BlockId): void {
  const place = placeOf(view(d), tableId)!;
  const id = idSource(d)();
  step(d, { type: "insert_block", parentId: place.parentId, index: place.index, block: { id, type: d.state.schema.defaultBlock, content: [] } });
  step(d, { type: "remove_block", blockId: tableId });
  d.selection = caret({ blockId: id, offset: 0 });
}

function deleteTableCommand(d: Draft, args: Record<string, unknown>): void {
  for (let id = startBlock(d, "deleteTable", args); id !== null; id = parentOf(d, id)) {
    if (block(d, id).type === "table") return removeTable(d, id);
  }
  return notApplicable("The selection is not in a table.", "Put the caret in a table, or pass cellId.");
}

function countArg(args: Record<string, unknown>, name: string, fallback: number, max: number): number {
  const value = args[name];
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > max) {
    return badArgs("insertTable", `${name} must be a whole number from 1 to ${max}.`, `Pass ${name} between 1 and ${max}.`);
  }
  return value as number;
}

/** Inserts a table after the caret's text block (in place of it when empty) and puts the caret in the first cell. */
export function insertTableCommand(d: Draft, args: Record<string, unknown>, point: Point): void {
  const rows = countArg(args, "rows", 3, MAX_INSERTED_TABLE_CELLS);
  const columns = countArg(args, "columns", 3, MAX_TABLE_COLUMNS);
  if (rows * columns > MAX_INSERTED_TABLE_CELLS) return badArgs("insertTable", `rows × columns must be at most ${MAX_INSERTED_TABLE_CELLS}.`, "Insert a smaller table.");
  const headerRow = args.headerRow ?? true;
  if (typeof headerRow !== "boolean") return badArgs("insertTable", "headerRow must be true or false.", "Pass headerRow: true or false.");
  const schema = d.state.schema;
  if (!["table", "table_column", "table_row", "table_cell"].every((type) => schema.blocks.has(type))) return notApplicable("This schema has no tables.");
  const place = placeOf(view(d), point.blockId)!;
  const allowed = place.parentId === null ? schema.topLevel.has("table") : (schema.blocks.get(block(d, place.parentId).type)?.children ?? []).includes("table");
  if (!allowed) return notApplicable("A table is not allowed here.");

  const newId = idSource(d);
  const columnIds = Array.from({ length: columns }, newId);
  const tableRows: Block[] = Array.from({ length: rows }, (_, r) => ({
    id: newId(),
    type: "table_row",
    ...(headerRow && r === 0 ? { attrs: { header: true } } : {}),
    children: columnIds.map((columnId) => emptyCell(d, newId, columnId)),
  }));
  const table: Block = { id: newId(), type: "table", children: [...columnIds.map((id): Block => ({ id, type: "table_column" })), ...tableRows] };
  step(d, { type: "insert_block", parentId: place.parentId, index: place.index + 1, block: table });
  const target = block(d, point.blockId);
  if (target.content && target.content.length === 0) step(d, { type: "remove_block", blockId: target.id });
  // Something to type into after the table.
  const tablePlace = placeOf(view(d), table.id)!;
  const siblings = place.parentId === null ? view(d).doc.blocks : block(d, place.parentId).children!;
  if (tablePlace.index === siblings.length - 1) {
    step(d, { type: "insert_block", parentId: tablePlace.parentId, index: tablePlace.index + 1, block: { id: newId(), type: schema.defaultBlock, content: [] } });
  }
  caretIn(d, tableRows[0]!.children![0]);
}

/** Bodies of the table commands, by command name. */
export const tableCommands = {
  insertRowBefore: (d: Draft, args: Record<string, unknown>) => insertRow(d, args, "before"),
  insertRowAfter: (d: Draft, args: Record<string, unknown>) => insertRow(d, args, "after"),
  insertColumnBefore: (d: Draft, args: Record<string, unknown>) => insertColumn(d, args, "before"),
  insertColumnAfter: (d: Draft, args: Record<string, unknown>) => insertColumn(d, args, "after"),
  deleteRow: deleteRowCommand,
  deleteColumn: deleteColumnCommand,
  deleteTable: deleteTableCommand,
};
