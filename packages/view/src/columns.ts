// Columns: laid out side by side by the stylesheet while the text is wide enough for them, else one below the other.
import type { Block } from "@molat/engine";
import { COLUMN, COLUMNS } from "@molat/engine";
import type { BlockRenderer } from "./render.ts";

// The outer element is as wide as the text and is what the stylesheet measures; the columns sit in the one inside it.
export const renderColumns: BlockRenderer = (_block, document) => {
  const dom = document.createElement("div");
  dom.dataset.type = COLUMNS;
  const contentDOM = document.createElement("div");
  dom.append(contentDOM);
  return { dom, contentDOM };
};

export const renderColumn: BlockRenderer = (_block, document) => {
  const dom = document.createElement("div");
  dom.dataset.type = COLUMN;
  return { dom };
};

/** A column on screen. */
export interface ShownColumn {
  readonly block: Block;
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/**
 * The column above or below `from` on screen: of those in the nearest row that way, the one under the caret, or the
 * nearest to it. Null when no column is that way, as when all stand side by side.
 */
export function columnToward(columns: readonly ShownColumn[], from: ShownColumn, isUp: boolean, caretX: number): ShownColumn | null {
  const gapTo = ({ rect }: ShownColumn): number => (isUp ? from.rect.y - (rect.y + rect.height) : rect.y - (from.rect.y + from.rect.height));
  const sideways = ({ rect }: ShownColumn): number => Math.max(rect.x - caretX, caretX - (rect.x + rect.width), 0);
  let found: ShownColumn | null = null;
  for (const column of columns) {
    if (column === from || gapTo(column) < -1) continue;
    const closer = found === null ? -1 : isUp ? found.rect.y - column.rect.y : column.rect.y - found.rect.y;
    if (found === null || closer < -1 || (closer <= 1 && sideways(column) < sideways(found))) found = column;
  }
  return found;
}
