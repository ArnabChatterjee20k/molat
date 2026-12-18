// A table block of a document read as rows of text cells. Documents, pastes and agents can
// build any table, so every read is capped and linear in the table.

import { findBlock, tableGrid } from "@molat/engine";
import type { Block, Doc, Result } from "@molat/engine";
import { DEFAULT_CSV_LIMITS } from "./csv.ts";
import { ChartError } from "./error.ts";

/** Most characters of text a chart takes from a table block: what a chart block keeps inline as CSV. */
export const MAX_TABLE_BLOCK_TEXT_LENGTH = 262_144;

/** Longest text one table cell may hold: the CSV reader's own limit. */
const maxCellTextLength = DEFAULT_CSV_LIMITS.maxCellLength;

/** The rows of a table block as text, and whether the table is well formed (every slot covered by exactly one cell). */
export interface TableBlockCells {
  readonly rows: readonly (readonly string[])[];
  readonly isWellFormed: boolean;
  /** Whether the first row is marked as the header row (by its `header` attr or by being all header cells). */
  readonly hasHeaderRow: boolean;
}

/** The text of a cell: the text of its blocks in document order, one space between blocks. Throws `cell_too_large` rather than cut it. */
function cellText(cell: Block): string {
  const parts: string[] = [];
  let length = 0;
  // Explicit stack, last child first, so blocks are visited in document order whatever the nesting.
  const stack: Block[] = [cell];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.content) {
      const text = block.content.map((inline) => ("text" in inline ? inline.text : "")).join("");
      parts.push(text);
      length += text.length + 1;
      if (length - 1 > maxCellTextLength) throw new ChartError("cell_too_large", `A table cell holds more than ${maxCellTextLength} characters; a chart cannot take it.`);
    }
    const children = block.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  const text = parts.filter((part) => part !== "").join(" ");
  if (text.length > maxCellTextLength) throw new ChartError("cell_too_large", `A table cell holds more than ${maxCellTextLength} characters; a chart cannot take it.`);
  return text;
}

/**
 * The cells of a table block as text. A merged cell gives its text to the slot it starts in.
 * Fails with the engine's "not_a_table" or "too_large"; throws ChartError("input_too_large")
 * past MAX_TABLE_BLOCK_TEXT_LENGTH and ChartError("cell_too_large") for one very long cell.
 */
export function readTableBlockCells(table: Block): Result<TableBlockCells> {
  const grid = tableGrid(table);
  if (!grid.ok) return grid;
  const { rows, columnCount } = grid.value;
  if (rows.length * columnCount > MAX_TABLE_BLOCK_TEXT_LENGTH) {
    throw new ChartError("input_too_large", `The table has ${rows.length * columnCount} cells; a chart keeps at most ${MAX_TABLE_BLOCK_TEXT_LENGTH} characters of CSV.`);
  }
  const text: string[][] = rows.map(() => new Array<string>(columnCount).fill(""));
  let budget = MAX_TABLE_BLOCK_TEXT_LENGTH;
  for (const placed of grid.value.cells) {
    const value = cellText(placed.block);
    budget -= value.length;
    if (budget < 0) throw new ChartError("input_too_large", `The table holds more than ${MAX_TABLE_BLOCK_TEXT_LENGTH} characters; a chart keeps at most that much CSV.`);
    text[placed.row]![placed.column] = value;
  }
  const first = rows[0]?.children ?? [];
  const hasHeaderRow = rows[0]?.attrs?.header === true || (first.length > 0 && first.every((cell) => cell.type === "table_header"));
  return { ok: true, value: { rows: text, isWellFormed: grid.value.problems.length === 0, hasHeaderRow } };
}

/** The table block with this id, or undefined when there is none or it is another kind of block. */
export function findTableBlock(doc: Doc, id: string): Block | undefined {
  const block = findBlock(doc, id);
  return block?.type === "table" ? block : undefined;
}
