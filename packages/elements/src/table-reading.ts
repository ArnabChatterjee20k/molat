// Finds the table the selection is in, for the table menu and the column handles.
import { findBlock, findPlace, isTableCellType, type Block, type BlockId, type Doc, type Selection } from "@molat/engine";

/** The table the selection is in, and the cell its head (or first selected block) is in. */
export interface TableAtSelection {
  readonly table: Block;
  readonly cellId: BlockId;
}

/** The innermost table with a cell holding the selection (a caption has no cell, so it doesn't count), or null. Walks up from the selection, so it costs the selection's depth, not the document's size. */
export function tableAtSelection(doc: Doc, selection: Selection): TableAtSelection | null {
  const id = selection.kind === "text" ? selection.head.blockId : selection.blockIds[0];
  for (let current: BlockId | null | undefined = id; current != null; current = findPlace(doc, current)?.parentId) {
    const cell = findBlock(doc, current);
    if (!cell || !isTableCellType(cell.type)) continue;
    const rowId = findPlace(doc, current)?.parentId ?? null;
    const row = rowId === null ? undefined : findBlock(doc, rowId);
    const tableId = rowId === null ? null : (findPlace(doc, rowId)?.parentId ?? null);
    const table = tableId === null ? undefined : findBlock(doc, tableId);
    if (row?.type === "table_row" && table?.type === "table") return { table, cellId: cell.id };
  }
  return null;
}
