// Tables read from HTML and GFM Markdown: cells placed on a rectangular grid the way a browser
// places them, then written as anchored tables (table_column blocks, cells naming their column).
import { MAX_TABLE_COLUMNS } from "@molat/engine";
import type { JsonValue } from "@molat/engine";
import { ReadFailure, type Draft } from "./draft.ts";

/** Most columns a table read from HTML or Markdown may have; the engine's own limit. */
export const maxTableColumns = MAX_TABLE_COLUMNS;
/** Most cells a table read from HTML or Markdown may have, counting the cells that fill gaps. Past it the read fails with `too_large`. */
export const maxTableCells = 20_000;
/** The most grid slots all the tables of one read may have together, padded and spanned slots included. */
export const maxReadTableSlots = 50_000;

/** The grid slots the tables of one read have used so far; one per `fromHTML` or `fromMarkdown` call. */
export class TableBudget {
  private used = 0;

  /** Counts `slots` more slots, failing with `too_large` past `maxReadTableSlots` in total. */
  spend(slots: number): void {
    this.used += slots;
    if (this.used > maxReadTableSlots) throw tableTooLarge();
  }
}

export type ColumnAlign = "left" | "center" | "right";

/** A cell as a reader found it, before it is placed. */
export interface SourceCell {
  /** Written as a header cell (`<th>`). */
  readonly isHeaderCell: boolean;
  readonly colspan: number;
  readonly rowspan: number;
  readonly align?: ColumnAlign;
  readonly children: Draft[];
}

export interface SourceRow {
  readonly isHeader: boolean;
  readonly cells: readonly SourceCell[];
}

/** What a `<col>` (or a GFM alignment) says about `span` columns. */
export interface SourceColumns {
  readonly span: number;
  readonly width?: number;
  readonly align?: ColumnAlign;
  /** Says it is a header column, whatever its cells are. */
  readonly isHeader?: boolean;
}

export function tableTooLarge(): ReadFailure {
  return new ReadFailure({
    code: "too_large",
    message: `A table may have at most ${maxTableColumns} columns and ${maxTableCells} cells, and one read at most ${maxReadTableSlots} cells in all its tables, counting the cells that fill gaps and spans.`,
    fix: "Split the table into smaller tables.",
  });
}

interface Placed {
  readonly row: number;
  readonly column: number;
  readonly colspan: number;
  readonly rowspan: number;
  readonly cell: SourceCell;
}

const emptyParagraph = (): Draft => ({ type: "paragraph", content: [] });

/**
 * An anchored table from rows of cells, or null when there are no cells. Cells take the next free
 * slot of their row after cells from rows above that span into it, as in HTML. A span is clipped to
 * the table and to the next cell, a ragged row is padded with empty cells, and a row that is
 * a header row makes its cells header cells. Cells name their column as `#<index>`, which the
 * reader's final step turns into the column's id.
 *
 * Work is linear in the grid and capped: it fails with `too_large` past `maxTableColumns` columns
 * or `maxTableCells` slots, however large the spans say the table is, and the slots of every
 * table read with the same `budget` count together.
 */
export function tableDraft(rows: readonly SourceRow[], columns: readonly SourceColumns[], caption: Draft | undefined, budget: TableBudget = new TableBudget()): Draft | null {
  const rowCount = rows.length;
  /** For each column, the first row no cell from above covers any more. */
  const coveredUntil: number[] = [];
  const placed: Placed[] = [];
  let width = 0;
  let work = 0;
  const spend = (amount: number): void => {
    work += amount;
    if (work > maxTableCells) throw tableTooLarge();
  };
  for (let r = 0; r < rowCount; r++) {
    let cursor = 0;
    for (const cell of rows[r]!.cells) {
      while ((coveredUntil[cursor] ?? 0) > r) {
        cursor++;
        spend(1);
      }
      if (cursor >= maxTableColumns) throw tableTooLarge();
      let colspan = Math.max(1, Math.min(cell.colspan, maxTableColumns - cursor));
      for (let k = 1; k < colspan; k++) {
        if ((coveredUntil[cursor + k] ?? 0) > r) {
          colspan = k;
          break;
        }
      }
      spend(colspan);
      const rowspan = Math.max(1, Math.min(cell.rowspan, rowCount - r));
      for (let k = 0; k < colspan; k++) coveredUntil[cursor + k] = r + rowspan;
      placed.push({ row: r, column: cursor, colspan, rowspan, cell });
      cursor += colspan;
      width = Math.max(width, cursor);
    }
  }
  if (rowCount === 0 || width === 0) return null;
  if (rowCount * width > maxTableCells) throw tableTooLarge();
  budget.spend(rowCount * width);

  // A first row of header cells is the header row when nothing says which rows are.
  const isHeaderRow = rows.map((row) => row.isHeader);
  const first = rows[0]!;
  if (!isHeaderRow.some(Boolean) && first.cells.length > 0 && first.cells.every((cell) => cell.isHeaderCell)) isHeaderRow[0] = true;

  const widths: (number | undefined)[] = new Array(width).fill(undefined);
  const aligns: (ColumnAlign | undefined)[] = new Array(width).fill(undefined);
  const saysHeader = new Array<boolean>(width).fill(false);
  let index = 0;
  for (const run of columns) {
    for (let k = 0; k < run.span && index < width; k++, index++) {
      widths[index] = run.width;
      aligns[index] = run.align;
      saysHeader[index] = run.isHeader === true;
    }
    if (index >= width) break;
  }
  // A column whose body cells are all header cells is a header column (unless every column is).
  const bodyCells = new Array<number>(width).fill(0);
  const bodyHeaders = new Array<number>(width).fill(0);
  for (const { row, column, cell } of placed) {
    if (aligns[column] === undefined && cell.align !== undefined) aligns[column] = cell.align;
    if (isHeaderRow[row]) continue;
    bodyCells[column] = bodyCells[column]! + 1;
    if (cell.isHeaderCell) bodyHeaders[column] = bodyHeaders[column]! + 1;
  }
  const isHeaderColumn = bodyCells.map((count, column) => count > 0 && bodyHeaders[column] === count);
  if (isHeaderColumn.every(Boolean)) isHeaderColumn.fill(false);
  saysHeader.forEach((says, column) => {
    if (says) isHeaderColumn[column] = true;
  });

  const children: Draft[] = [];
  if (caption) children.push(caption);
  for (let c = 0; c < width; c++) {
    const attrs: Record<string, JsonValue> = {};
    if (widths[c] !== undefined) attrs.width = widths[c]!;
    if (aligns[c] !== undefined) attrs.align = aligns[c]!;
    if (isHeaderColumn[c]) attrs.header = true;
    children.push(Object.keys(attrs).length ? { type: "table_column", attrs } : { type: "table_column" });
  }

  const covered = new Array<number>(width).fill(0);
  let next = 0;
  for (let r = 0; r < rowCount; r++) {
    const cells: Draft[] = [];
    for (let c = 0; c < width; ) {
      const start = placed[next];
      if (start && start.row === r && start.column === c) {
        next++;
        for (let k = 0; k < start.colspan; k++) covered[c + k] = r + start.rowspan;
        const attrs: Record<string, JsonValue> = { column: `#${c}` };
        if (start.colspan > 1) attrs.colspan = start.colspan;
        if (start.rowspan > 1) attrs.rowspan = start.rowspan;
        const isHeaderCell = start.cell.isHeaderCell && !isHeaderRow[r] && !isHeaderColumn[c];
        cells.push({ type: isHeaderCell ? "table_header" : "table_cell", attrs, children: start.cell.children.length ? start.cell.children : [emptyParagraph()] });
        c += start.colspan;
      } else {
        if (covered[c]! <= r) cells.push({ type: "table_cell", attrs: { column: `#${c}` }, children: [emptyParagraph()] });
        c++;
      }
    }
    children.push(isHeaderRow[r] ? { type: "table_row", attrs: { header: true }, children: cells } : { type: "table_row", children: cells });
  }
  return { type: "table", children };
}
