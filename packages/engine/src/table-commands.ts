// Commands that insert a table and insert or delete its rows and columns. See tableGrid for what a table means.
import { createBlockId } from "./block-id.ts";
import { Abort, abort, badArgs, block, notApplicable, step, view } from "./command-draft.ts";
import { blockOf, firstTextIn, placeOf } from "./doc-index.ts";
import { ownValue } from "./json.ts";
import type { Actor, Attrs, Block, BlockId, JsonValue, Point } from "./model.ts";
import type { Result } from "./operation.ts";
import { caret } from "./selection.ts";
import { finishDraft, isIdTaken, startDraft } from "./state.ts";
import type { AppliedTransaction, Draft, EditorState } from "./state.ts";
import { insertedAround, isOwnSuggestion, suggestionUnsupported } from "./suggest.ts";
import { isTableCellType, MAX_TABLE_COLUMNS, MAX_TABLE_SLOTS, tableGrid } from "./table.ts";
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

// Cell commands: merge and split cells, header rows and columns, column widths, the caption.

function mergesTooMuch(): never {
  return notApplicable(`A merge may move at most ${MAX_MERGED_BLOCKS} cells and blocks.`, "Merge a smaller area.");
}

/** The cells a merge covers: `args.cellIds`, else the selected cells, or the cells at both ends of a text selection. */
function selectedCells(d: Draft, args: Record<string, unknown>): { tableId: BlockId; cellIds: BlockId[] } {
  let starts: BlockId[];
  if (args.cellIds !== undefined) {
    if (!Array.isArray(args.cellIds) || !args.cellIds.every((id) => typeof id === "string")) {
      return badArgs("mergeCells", "cellIds must be a list of block ids.", "Pass the ids of the cells to merge, or leave it out to use the selection.");
    }
    if (args.cellIds.length > MAX_TABLE_SLOTS) return badArgs("mergeCells", `cellIds may name at most ${MAX_TABLE_SLOTS} cells.`, "Pass the cells at two opposite corners: the merge covers the rectangle between them.");
    starts = args.cellIds as BlockId[];
    for (const id of starts) if (!blockOf(view(d), id)) return abort("block_not_found", `No block with id "${id}".`);
  } else {
    const selection = d.selection;
    if (!selection) return notApplicable("Nothing is selected.");
    starts = selection.kind === "blocks" ? [...selection.blockIds] : [selection.anchor.blockId, selection.head.blockId];
  }
  let tableId: BlockId | null = null;
  const seenStarts = new Set<BlockId>();
  const seenCells = new Set<BlockId>();
  const cellIds: BlockId[] = [];
  for (const start of starts) {
    if (seenStarts.has(start)) continue;
    seenStarts.add(start);
    const target = targetCell(d, "mergeCells", { cellId: start });
    if (tableId !== null && target.tableId !== tableId) return notApplicable("The cells are in different tables.");
    tableId = target.tableId;
    if (seenCells.has(target.cellId)) continue;
    seenCells.add(target.cellId);
    cellIds.push(target.cellId);
    // The merge covers at least these, so it is refused before the rest are looked up.
    if (cellIds.length > MAX_MERGED_BLOCKS) return mergesTooMuch();
  }
  if (tableId === null) return notApplicable("No cells are selected.");
  return { tableId, cellIds };
}

/** Removes rows left without children; cells spanning across them get shorter. False when every row is empty. */
function dropEmptyRows(d: Draft, rows: readonly Block[], cells: readonly { readonly id: BlockId; readonly row: number; readonly rowspan: number }[]): boolean {
  const isEmpty = rows.map((row) => block(d, row.id).children!.length === 0);
  if (isEmpty.every(Boolean)) return false;
  for (const cell of cells) {
    if (!blockOf(view(d), cell.id)) continue;
    let lost = 0;
    for (let r = cell.row + 1; r < cell.row + cell.rowspan; r++) if (isEmpty[r]) lost++;
    if (lost > 0) patchAttrs(d, cell.id, { rowspan: cell.rowspan - lost }, spanDefaults);
  }
  rows.forEach((row, r) => {
    if (isEmpty[r]) step(d, { type: "remove_block", blockId: row.id });
  });
  return true;
}

/**
 * Merges the smallest rectangle holding the selected cells (grown until no cell sticks out of it)
 * into its first cell. Content of the other cells moves into it, in reading order.
 */
function mergeCellsCommand(d: Draft, args: Record<string, unknown>): void {
  const { tableId, cellIds } = selectedCells(d, args);
  const grid = anchoredGrid(d, tableId);
  let top = Infinity;
  let left = Infinity;
  let bottom = -Infinity;
  let right = -Infinity;
  const include = (cell: GridCell): void => {
    top = Math.min(top, cell.row);
    left = Math.min(left, cell.column);
    bottom = Math.max(bottom, cell.row + cell.rowspan - 1);
    right = Math.max(right, cell.column + cell.colspan - 1);
  };
  for (const id of cellIds) include(shownCell(grid, id));
  // Grow until no cell sticks out. Each pass scans only the slots the last pass added, so every slot is read once.
  let scanned: [number, number, number, number] | null = null;
  while (!scanned || scanned[0] !== top || scanned[1] !== left || scanned[2] !== bottom || scanned[3] !== right) {
    const [t0, l0, b0, r0]: [number, number, number, number] = scanned ?? [top, left, top - 1, left - 1];
    const [t, l, b, rt]: [number, number, number, number] = [top, left, bottom, right];
    for (let r = t; r <= b; r++) {
      const isOldRow = r >= t0 && r <= b0;
      for (let c = l; c <= rt; c++) {
        if (isOldRow && c >= l0 && c <= r0) {
          c = r0;
          continue;
        }
        const cell = grid.cellAt(r, c);
        if (cell) include(cell);
      }
    }
    scanned = [t, l, b, rt];
  }
  const covered = grid.cells.filter((cell) => cell.row >= top && cell.row <= bottom && cell.column >= left && cell.column <= right);
  if (covered.length < 2) return notApplicable("Select at least two cells to merge.");
  const inserted = d.suggest && insertedAround(d, tableId);
  // Merging moves blocks and removes cells, which can't be suggested as one change: only the author's own new table takes it.
  if (d.suggest && !(inserted && isOwnSuggestion(inserted.suggestion!, d.suggest.actor))) throw new Abort(suggestionUnsupported("changing the structure of a table").error);
  let moving = covered.length;
  for (const cell of covered) if (!isEmptyCell(cell.block)) moving += cell.block.children!.length;
  if (moving > MAX_MERGED_BLOCKS) return mergesTooMuch();
  const merged = covered[0]!;
  const mergedId = merged.block.id;
  if (merged.row !== top) step(d, { type: "move_block", blockId: mergedId, parentId: grid.rows[top]!.id, index: cellIndex(d, grid, grid.rows[top]!.id, left) });
  const rowspan = bottom - top + 1;
  patchAttrs(d, mergedId, { column: grid.columns[left]!.id, colspan: right - left + 1, rowspan }, spanDefaults);
  for (const other of covered.slice(1)) {
    const cell = block(d, other.block.id);
    if (!isEmptyCell(cell)) {
      const at = block(d, mergedId).children!.length;
      cell.children!.forEach((child, i) => step(d, { type: "move_block", blockId: child.id, parentId: mergedId, index: at + i }));
    }
    step(d, { type: "remove_block", blockId: cell.id });
  }
  const spans = grid.cells.map((cell) => (cell === merged ? { id: mergedId, row: top, rowspan } : { id: cell.block.id, row: cell.row, rowspan: cell.rowspan }));
  dropEmptyRows(d, grid.rows, spans);
  caretIn(d, block(d, mergedId));
}

/** Most cells and content blocks one merge moves. */
export const MAX_MERGED_BLOCKS = 5_000;

/** Splits a merged cell back into one cell per slot; the new cells are empty. */
function splitCellCommand(d: Draft, args: Record<string, unknown>): void {
  const target = targetCell(d, "splitCell", args);
  const grid = anchoredGrid(d, target.tableId);
  const placed = shownCell(grid, target.cellId);
  if (placed.colspan === 1 && placed.rowspan === 1) return notApplicable("The cell is not merged.");
  if (placed.colspan * placed.rowspan - 1 > MAX_INSERTED_TABLE_CELLS) {
    return notApplicable(`A split may add at most ${MAX_INSERTED_TABLE_CELLS} cells.`, "Split a smaller merged cell.");
  }
  patchAttrs(d, placed.block.id, { colspan: 1, rowspan: 1 }, spanDefaults);
  const newId = idSource(d);
  for (let r = placed.row; r < placed.row + placed.rowspan; r++) {
    const rowId = grid.rows[r]!.id;
    for (let c = placed.column; c < placed.column + placed.colspan; c++) {
      if (r === placed.row && c === placed.column) continue;
      step(d, { type: "insert_block", parentId: rowId, index: cellIndex(d, grid, rowId, c), block: emptyCell(d, newId, grid.columns[c]!.id, placed.block.type === "table_header") });
    }
  }
}

function toggleHeader(d: Draft, args: Record<string, unknown>, of: "row" | "column"): void {
  const target = targetCell(d, of === "row" ? "toggleHeaderRow" : "toggleHeaderColumn", args);
  const grid = anchoredGrid(d, target.tableId);
  const placed = shownCell(grid, target.cellId);
  const index = placed[of];
  const owner = of === "row" ? grid.rows[index]! : grid.columns[index]!;
  if (!headerLines(grid, of)[index]) {
    patchAttrs(d, owner.id, { header: true }, { header: false });
    return;
  }
  patchAttrs(d, owner.id, { header: false }, { header: false });
  // Header cells that make the line a header become plain cells, unless the other line they start
  // in is a header. If keeping those would leave the line all header cells, they go too.
  const other = of === "row" ? "column" : "row";
  const otherHeaders = headerLines(grid, other);
  const line = grid.cells.filter((cell) => cell[of] === index);
  const headerCells = line.filter((cell) => cell.block.type === "table_header");
  let plain = headerCells.filter((cell) => !otherHeaders[cell[other]]);
  if (plain.length === 0 && headerCells.length === line.length) plain = headerCells;
  // A converted cell may be what made the other line a header (all its cells header cells): flag that line first, so it stays one.
  const keptLines = new Set(plain.map((cell) => cell[other]).filter((i) => otherHeaders[i]));
  for (const i of keptLines) patchAttrs(d, (other === "row" ? grid.rows[i]! : grid.columns[i]!).id, { header: true }, { header: false });
  for (const cell of plain) step(d, { type: "set_block", blockId: cell.block.id, blockType: "table_cell" });
}

/** Most pixels `setColumnWidth` accepts. */
export const MAX_COLUMN_WIDTH = 100_000;

/** Sets the width, in pixels (null: automatic), of the column the cell starts in. */
function setColumnWidthCommand(d: Draft, args: Record<string, unknown>): void {
  const width = args.width;
  if (width !== null && (typeof width !== "number" || !Number.isFinite(width) || width < 1 || width > MAX_COLUMN_WIDTH)) {
    return badArgs("setColumnWidth", `width must be a number of pixels from 1 to ${MAX_COLUMN_WIDTH}, or null.`, "Pass { width: 120 }, or { width: null } for automatic.");
  }
  const target = targetCell(d, "setColumnWidth", args);
  const grid = anchoredGrid(d, target.tableId);
  const placed = shownCell(grid, target.cellId);
  patchAttrs(d, grid.columns[placed.column]!.id, { width }, { width: null });
}

/** Adds an empty caption and puts the caret in it, or removes the caption. */
function toggleCaptionCommand(d: Draft, args: Record<string, unknown>): void {
  for (let id = startBlock(d, "toggleCaption", args); id !== null; id = parentOf(d, id)) {
    if (block(d, id).type !== "table") continue;
    const grid = gridOf(d, id);
    if (grid.caption) {
      const isCaretInCaption = d.selection?.kind === "text" && (d.selection.head.blockId === grid.caption.id || d.selection.anchor.blockId === grid.caption.id);
      step(d, { type: "remove_block", blockId: grid.caption.id });
      if (isCaretInCaption) caretIn(d, grid.cells[0]?.block);
      return;
    }
    const captionId = idSource(d)();
    step(d, { type: "insert_block", parentId: id, index: 0, block: { id: captionId, type: "table_caption", content: [] } });
    d.selection = caret({ blockId: captionId, offset: 0 });
    return;
  }
  return notApplicable("The selection is not in a table.", "Put the caret in a table, or pass cellId.");
}

/**
 * Makes the missing cell of an empty slot and puts the caret in it. Two people doing it at once make two cells: were
 * they one block, sync would show the text of only one of them. Repair shows the second in a new column when it holds
 * content. It is not an undo step: an empty cell reads as the empty slot did.
 */
function insertCellCommand(d: Draft, args: Record<string, unknown>): void {
  const { tableId, row, column } = args;
  if (typeof tableId !== "string" || !Number.isInteger(row) || !Number.isInteger(column)) {
    return badArgs("insertCell", "tableId must be a block id, and row and column whole numbers.", "Pass { tableId, row, column }, counted from 0 as tableGrid does.");
  }
  if (!blockOf(view(d), tableId)) return abort("block_not_found", `No block with id "${tableId}".`);
  const [r, c] = [row as number, column as number];
  const found = gridOf(d, tableId);
  if (r < 0 || r >= found.rows.length || c < 0 || c >= found.columnCount) return notApplicable("The table has no such row and column.");
  if (found.cellAt(r, c)) return notApplicable("There is a cell in this place already.");
  const grid = anchoredGrid(d, tableId);
  // A line without the flag is a header while all its cells are header cells: a plain cell would end that.
  // One that is a header cell for its other line says nothing about this one.
  const headerRows = headerLines(grid, "row");
  const headerColumns = headerLines(grid, "column");
  const allHeaders = (cells: readonly GridCell[]): boolean => cells.length > 0 && cells.every((cell) => cell.block.type === "table_header");
  const isHeaderCell = allHeaders(grid.cells.filter((cell) => cell.row === r && !headerColumns[cell.column])) || allHeaders(grid.cells.filter((cell) => cell.column === c && !headerRows[cell.row]));
  const cell = emptyCell(d, idSource(d), grid.columns[c]!.id, isHeaderCell);
  const rowId = grid.rows[r]!.id;
  step(d, { type: "insert_block", parentId: rowId, index: cellIndex(d, grid, rowId, c), block: cell });
  d.unrecordedOps = d.run.applied.length;
  caretIn(d, cell);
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
  mergeCells: mergeCellsCommand,
  splitCell: splitCellCommand,
  toggleHeaderRow: (d: Draft, args: Record<string, unknown>) => toggleHeader(d, args, "row"),
  toggleHeaderColumn: (d: Draft, args: Record<string, unknown>) => toggleHeader(d, args, "column"),
  setColumnWidth: setColumnWidthCommand,
  toggleCaption: toggleCaptionCommand,
  insertCell: insertCellCommand,
};

// Repair. Concurrent edits can leave orphans (cells of a deleted column), overlaps (a cell inserted
// inside a concurrently merged area) and cells past the last column. Repair only removes and moves
// blocks that exist and sets attrs to values every replica computes alike, so replicas that repair
// the same state at once converge. Gaps are left for a person to fill: two replicas filling one gap
// would make two cells.

/**
 * Most blocks repair moves, removes or anchors in one table. A table needing more is left as it
 * is, hidden cells and all: nothing in it is lost, and a person can still edit or delete it. Keeps
 * repair, which runs after every remote transaction, bounded on hostile documents.
 */
export const MAX_REPAIRED_BLOCKS = 5_000;

/**
 * Most captions repair folds into one. Concurrent toggleCaption calls leave a few; a table with
 * more keeps them as they are (the first is shown), so folding stays cheap on hostile documents.
 */
const MAX_FOLDED_CAPTIONS = 64;

/**
 * The captions before the table's first row, up to one past MAX_FOLDED_CAPTIONS. Columns between
 * them are skipped: concurrent inserts at the table's start can put a column between two captions,
 * and columns hold no text, so the captions are still next to each other in the text. Only these
 * fold: a caption after a row has other text between it and the first, so joining it would copy
 * its text, which can duplicate it or lose a peer's typing into it.
 */
function leadingCaptions(table: Block): Block[] {
  const captions: Block[] = [];
  for (const child of table.children!) {
    if (child.type === "table_column") continue;
    if (child.type !== "table_caption" || captions.length > MAX_FOLDED_CAPTIONS) break;
    captions.push(child);
  }
  return captions;
}

/** A span attr as tableGrid reads it: a whole number from 1, else 1. */
function spanOf(value: unknown): number {
  return Number.isInteger(value) && (value as number) >= 1 ? (value as number) : 1;
}

function isEmptyCell(cell: Block): boolean {
  return cell.children!.every((child) => child.content !== undefined && child.content.length === 0);
}

/** An id for a block repair creates in place of a table: derived from the table's, so replicas repairing at once create the same block. */
function derivedId(d: Draft, base: string): BlockId {
  let id = base;
  for (let n = 1; isIdTaken(d, id); n++) id = `${base}.${n}`;
  return id;
}

/** How many blocks repairing the table would touch, or Infinity past MAX_REPAIRED_BLOCKS. */
function repairSize(table: Block, grid: TableGrid, kept: number, newColumns: number): number {
  // Captions move out when the table is replaced.
  let size = table.children!.filter((child) => child.type === "table_caption").length;
  if (!grid.isAnchored) size += grid.columnCount + grid.cells.length;
  // An empty hidden cell is removed; one holding content is re-anchored and moved to its row's end.
  for (const problem of grid.problems) if (problem.kind !== "gap") size += 1;
  size += kept;
  // Each new column: a column block, and an empty cell (or the kept cell) in every row.
  size += newColumns * (1 + grid.rows.length);
  // Cells whose stored colspan reaches past the last column are clamped once columns are added.
  if (newColumns > 0) for (const cell of grid.cells) if (spanOf(ownValue(cell.block.attrs, "colspan")) > cell.colspan) size++;
  return size > MAX_REPAIRED_BLOCKS ? Infinity : size;
}

/**
 * Removes a table that has nothing left to show. Its captions become paragraphs; when it has none,
 * an empty paragraph takes its place.
 */
function replaceTable(d: Draft, tableId: BlockId): void {
  const place = placeOf(view(d), tableId)!;
  // Two people adding a caption at once leave two: every one becomes a paragraph, in order.
  const captions = block(d, tableId).children!.filter((child) => child.type === "table_caption");
  captions.forEach((caption, i) => {
    step(d, { type: "move_block", blockId: caption.id, parentId: place.parentId, index: place.index + i });
    step(d, { type: "set_block", blockId: caption.id, blockType: d.state.schema.defaultBlock, attrs: {} });
  });
  if (captions.length === 0) {
    step(d, { type: "insert_block", parentId: place.parentId, index: place.index, block: { id: derivedId(d, `${tableId}p`), type: d.state.schema.defaultBlock, content: [] } });
  }
  step(d, { type: "remove_block", blockId: tableId });
}

/** A hidden cell repair keeps because it holds content, with the rows it is to cover. */
interface KeptCell {
  readonly id: BlockId;
  readonly row: number;
  readonly rowspan: number;
}

/**
 * Which new column each kept cell goes in (by index), and how many there are: the first new column
 * whose rows the cell would cover are free. Cells in different rows share one. Null as soon as more
 * than `limit` new columns are needed. `kept` is in row order, so a column is free from the row its
 * last cell ends at, and a row's cells never look at a column twice: work is bounded by the slots
 * the new columns hold.
 */
function lanesFor(kept: readonly KeptCell[], limit: number): { readonly laneOf: number[]; readonly count: number } | null {
  const freeFrom: number[] = [];
  const laneOf: number[] = [];
  let lane = 0;
  for (const [k, cell] of kept.entries()) {
    // In the same row, every column up to the last one used is taken.
    lane = k > 0 && kept[k - 1]!.row === cell.row ? lane + 1 : 0;
    while (lane < freeFrom.length && freeFrom[lane]! > cell.row) lane++;
    if (lane >= limit) return null;
    freeFrom[lane] = cell.row + cell.rowspan;
    laneOf.push(lane);
  }
  return { laneOf, count: freeFrom.length };
}

/**
 * Shows the kept cells in new columns at the table's end: each in the first new column whose rows
 * it would cover are free, one column wide. Every other row gets an empty cell in each new column,
 * so no row is short. Kept cells and padding go to the end of their rows, in column order. Ids come
 * from the cells' and rows' own, so replicas repairing the same table at once write the same blocks.
 */
function showKeptCells(d: Draft, tableId: BlockId, rows: readonly Block[], kept: readonly KeptCell[]): void {
  const lanes: { readonly id: BlockId; readonly cellAt: (BlockId | undefined)[] }[] = [];
  const { laneOf } = lanesFor(kept, Infinity)!;
  for (const [k, cell] of kept.entries()) {
    // lanesFor numbers new columns in the order they are first needed, so this one is the next to make or made already.
    let lane = lanes[laneOf[k]!];
    if (!lane) {
      lane = { id: derivedId(d, `${cell.id}.column`), cellAt: new Array<BlockId | undefined>(rows.length) };
      const children = block(d, tableId).children!;
      let index = 0;
      for (let c = 0; c < children.length; c++) if (children[c]!.type === "table_column" || children[c]!.type === "table_caption") index = c + 1;
      step(d, { type: "insert_block", parentId: tableId, index, block: { id: lane.id, type: "table_column" } });
      lanes.push(lane);
    }
    for (let r = cell.row; r < cell.row + cell.rowspan; r++) lane.cellAt[r] = cell.id;
    patchAttrs(d, cell.id, { column: lane.id, colspan: 1, rowspan: cell.rowspan }, spanDefaults);
  }
  const keptIds = new Set(kept.map((cell) => cell.id));
  rows.forEach((row, r) => {
    for (const lane of lanes) {
      const id = lane.cellAt[r];
      const children = block(d, row.id).children!;
      if (id !== undefined) {
        // Covered from a row above by a kept cell's span: nothing to add.
        if (!keptIds.has(id) || parentOf(d, id) !== row.id) continue;
        step(d, { type: "move_block", blockId: id, parentId: row.id, index: children.length - 1 });
        continue;
      }
      const padId = derivedId(d, `${row.id}.${lane.id}`);
      const paragraphId = derivedId(d, `${padId}p`);
      const ids = [padId, paragraphId];
      step(d, { type: "insert_block", parentId: row.id, index: children.length, block: emptyCell(d, () => ids.shift()!, lane.id, isHeader(row)) });
    }
  });
}

/**
 * Repairs one table. A hidden cell (an orphan, whose column is gone, or one overlapping another)
 * that holds content is never removed or merged away: a peer may be moving text into it at the
 * same time, which would go with it. It is shown in a new column instead (see showKeptCells). An
 * empty hidden cell goes. Extra captions at the start of the table join the first. Text is never
 * dropped. Work is linear in the table and capped by MAX_REPAIRED_BLOCKS.
 */
function repairTable(d: Draft, tableId: BlockId): void {
  const first = gridOf(d, tableId);
  const captions = leadingCaptions(block(d, tableId));
  const foldsCaptions = captions.length > 1 && captions.length <= MAX_FOLDED_CAPTIONS;
  if (first.isAnchored && !foldsCaptions && !first.problems.some((problem) => problem.kind !== "gap")) return;
  // The hidden cells that hold content, and the new columns they will need, before anything is written.
  const hiddenIds = new Set<BlockId>();
  for (const problem of first.problems) if (problem.kind !== "gap") hiddenIds.add(problem.cellId);
  const keeping: KeptCell[] = [];
  first.rows.forEach((row, r) => {
    for (const child of row.children!) {
      if (hiddenIds.has(child.id) && !isEmptyCell(child)) keeping.push({ id: child.id, row: r, rowspan: Math.min(spanOf(ownValue(child.attrs, "rowspan")), first.rows.length - r) });
    }
  });
  // Each kept cell counts twice (see repairSize), so a table with this many is past the cap whatever its columns.
  if (2 * keeping.length > MAX_REPAIRED_BLOCKS) return;
  // A table that would pass the limits with its new columns is left as it is.
  const mostColumns = Math.min(MAX_TABLE_COLUMNS, Math.floor(MAX_TABLE_SLOTS / Math.max(1, first.rows.length)));
  const lanes = lanesFor(keeping, mostColumns - first.columnCount);
  if (lanes === null || repairSize(block(d, tableId), first, keeping.length, lanes.count) === Infinity) return;
  // Two people adding a caption at once leave two: the later ones' text joins the first, in order.
  if (foldsCaptions && first.columnCount > 0) for (const extra of captions.slice(1)) step(d, { type: "merge_block", blockId: extra.id, intoBlockId: captions[0]!.id });
  const grid = first.columnCount > 0 && !first.isAnchored ? anchoredGrid(d, tableId) : first;
  const hidden = new Set<BlockId>();
  for (const problem of grid.problems) if (problem.kind !== "gap") hidden.add(problem.cellId);
  const kept: KeptCell[] = [];
  for (let r = 0; r < grid.rows.length; r++) {
    for (const child of block(d, grid.rows[r]!.id).children!) {
      if (!hidden.has(child.id)) continue;
      if (isEmptyCell(child)) step(d, { type: "remove_block", blockId: child.id });
      else kept.push({ id: child.id, row: r, rowspan: Math.min(spanOf(ownValue(child.attrs, "rowspan")), grid.rows.length - r) });
    }
  }
  if (kept.length === 0) {
    if (grid.columnCount === 0 || !dropEmptyRows(d, grid.rows, grid.cells.map((cell) => ({ id: cell.block.id, row: cell.row, rowspan: cell.rowspan })))) replaceTable(d, tableId);
    return;
  }
  // New columns go at the end: a cell whose stored colspan reaches past the last column (shown clipped) keeps its width.
  for (const cell of grid.cells) {
    if (spanOf(ownValue(cell.block.attrs, "colspan")) > cell.colspan) patchAttrs(d, cell.block.id, { colspan: cell.colspan }, spanDefaults);
  }
  const spans = [...grid.cells.map((cell) => ({ id: cell.block.id, row: cell.row, rowspan: cell.rowspan })), ...kept];
  dropEmptyRows(d, grid.rows, spans);
  // Rows and spans after the empty rows went: a kept cell's rowspan shrank with the rows it lost.
  const rows = grid.rows.filter((row) => blockOf(view(d), row.id));
  const rowOf = new Map(rows.map((row, r) => [row.id, r]));
  showKeptCells(
    d,
    tableId,
    rows,
    kept.map((cell) => {
      const row = rowOf.get(parentOf(d, cell.id)!)!;
      return { id: cell.id, row, rowspan: Math.min(spanOf(ownValue(block(d, cell.id).attrs, "rowspan")), rows.length - row) };
    }),
  );
}

const repairActor: Actor = { kind: "system", id: "table-repair" };

/** Tables repair had nothing to do in, nor in the tables inside them. A block never changes in place, so these need no second look. */
const settledTables = new WeakSet<Block>();

/**
 * Repairs every table in the doc that has orphans, overlaps, cells past the last column or a few
 * captions in a row at its start (folded into the first), and anchors tables written without columns. Run it after
 * remote transactions: the result is not added to undo history. An empty hidden cell is removed; one
 * holding content is never removed or merged away (a peer may be moving text into it at the same
 * time) but shown in a new column, other rows getting an empty cell there, so no text is lost. What a
 * peer types in an empty one at the same time stays too, as a line of its own (`keepsLateText`); gaps
 * are left as they are. A table needing more than MAX_REPAIRED_BLOCKS changes is
 * left alone. Repairing a repaired doc changes nothing.
 */
export function repairTables(state: EditorState, actor: Actor = repairActor): Result<AppliedTransaction> {
  const d = startDraft(state, actor);
  const tables: Block[] = [];
  // A loop, not a spread: a container may have more children than a call takes arguments.
  const stack: Block[] = [];
  for (const top of state.doc.blocks) stack.push(top);
  while (stack.length) {
    const next = stack.pop()!;
    if (next.type === "table") {
      if (settledTables.has(next)) continue;
      tables.push(next);
    }
    if (next.children) for (const child of next.children) stack.push(child);
  }
  try {
    for (const { id } of tables) {
      const table = blockOf(view(d), id);
      if (!table || table.type !== "table") continue;
      const grid = tableGrid(table);
      if (grid.ok) repairTable(d, id);
    }
  } catch (error) {
    if (error instanceof Abort) return { ok: false, error: error.error };
    throw error;
  }
  if (d.run.applied.length === 0) for (const table of tables) settledTables.add(table);
  return finishDraft(d, { transaction: { actor, addToHistory: false, keepsLateText: true } });
}
