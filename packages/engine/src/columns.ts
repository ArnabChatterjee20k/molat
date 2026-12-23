// Columns: a layout of two to four columns side by side, each holding ordinary blocks. It sits at the top level only.
// Two people editing at once can leave a layout with one column or with more than four: it is shown as it is, and the
// next command run in it puts that right (see fixColumnsAround in commands.ts).
import type { Block } from "./model.ts";

// Named like this because apps have blocks of their own called `columns` and `column`, which are left alone.
export const COLUMNS = "column_layout";
export const COLUMN = "layout_column";
export const MIN_COLUMNS = 2;
export const MAX_COLUMNS = 4;

/** Whether nothing is written in a column: it holds only empty text blocks. */
export function isEmptyColumn(column: Block): boolean {
  return (column.children ?? []).every((child) => child.content?.length === 0);
}
