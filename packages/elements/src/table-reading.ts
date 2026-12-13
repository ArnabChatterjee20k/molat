// Finds the table the selection is in, for the table menu and the column handles.
import { isTableCellType, type Block, type BlockId, type Doc, type Selection } from "@molat/engine";

/** The table the selection is in, and the cell its head (or first selected block) is in. */
export interface TableAtSelection {
  readonly table: Block;
  readonly cellId: BlockId;
}

/** The blocks from the top of the document down to `id`, or null when it isn't in the document. Iterative, so depth costs no stack. */
function pathTo(doc: Doc, id: BlockId): Block[] | null {
  const stack: { block: Block; path: Block[] }[] = doc.blocks.map((block) => ({ block, path: [block] }));
  while (stack.length > 0) {
    const { block, path } = stack.pop()!;
    if (block.id === id) return path;
    for (const child of block.children ?? []) stack.push({ block: child, path: [...path, child] });
  }
  return null;
}

/** The innermost table with a cell holding the selection (a caption has no cell, so it doesn't count), or null. */
export function tableAtSelection(doc: Doc, selection: Selection): TableAtSelection | null {
  const id = selection.kind === "text" ? selection.head.blockId : selection.blockIds[0];
  if (id === undefined) return null;
  const path = pathTo(doc, id);
  if (!path) return null;
  for (let index = path.length - 3; index >= 0; index--) {
    const [table, row, cell] = [path[index]!, path[index + 1]!, path[index + 2]!];
    if (table.type === "table" && row.type === "table_row" && isTableCellType(cell.type)) return { table, cellId: cell.id };
  }
  return null;
}
