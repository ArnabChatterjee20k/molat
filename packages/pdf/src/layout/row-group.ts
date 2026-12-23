// Drawing a group of table rows: whole, or in pieces when it is taller than a page.
import type { GridCell } from "@molat/engine";
import type { Fragment, Layer } from "./blocks.ts";
import { colors, shifted, type Paint } from "./paint.ts";

/** A cell's content laid out on its own: fragments stacked from the cell's content top. */
export interface CellContent {
  readonly cell: GridCell;
  readonly isHeader: boolean;
  /** Left edge and width of the cell, borders included. */
  readonly x: number;
  readonly width: number;
  readonly items: readonly { readonly fragment: Fragment; readonly top: number; readonly space: number }[];
}

/** Rows joined by cells that span them, or a single row. */
export interface RowGroup {
  /** The cells that start in each row. */
  readonly rows: readonly (readonly CellContent[])[];
  /** Index in the table of the first row. */
  readonly start: number;
  readonly emptyRowHeight: number;
  /** Space above and below a cell's content. */
  readonly padding: number;
  /** Cells have no borders: the columns of a layout. */
  readonly isBorderless?: boolean;
}

/** The part of a row group that one page holds, positioned from its own top. */
export interface RowGroupPiece {
  readonly height: number;
  readonly layers: Layer[];
  readonly links: Fragment["links"];
  readonly anchors: readonly string[];
  /** Headings in the columns of a layout. */
  readonly headings: NonNullable<Fragment["headings"]>;
}

/** A cell that has started and not ended, and how far its content is drawn. */
interface OpenCell {
  readonly content: CellContent;
  readonly lastRow: number;
  /** Its top in the current piece. */
  top: number;
  /** The first item not drawn yet. */
  next: number;
}

export interface PieceRoom {
  /** Height the first piece may take. */
  readonly first: number;
  /** Height each later piece may take. */
  readonly later: number;
  /** The first piece starts a page, so waiting for the next page wouldn't give it more room. */
  readonly isPageStart: boolean;
  /** Draw a continued cell's borders also where it has no content left. */
  readonly hasEmptyCells: boolean;
}

/**
 * The group in pieces that fit the room, one page each; each cell goes on where it stopped on the page before. A row that
 * fits a page moves to the next one whole. Null when the first piece has no room for the start of every cell in the first row.
 * Work is linear in the content plus the open cells of each piece.
 */
export function rowGroupPieces(group: RowGroup, room: PieceRoom): RowGroupPiece[] | null {
  const { rows, padding } = group;
  if (!room.isPageStart && room.first < group.emptyRowHeight) return null;
  const pieces: RowGroupPiece[] = [];
  let open: OpenCell[] = [];
  let row = 0;
  let isRowStarted = false;
  while (row < rows.length) {
    const isFirst = pieces.length === 0;
    const limit = isFirst ? room.first : room.later;
    const piece = newPiece();
    let y = 0;
    for (const cell of open) cell.top = 0;
    while (row < rows.length) {
      if (!isRowStarted) for (const content of rows[row]!) open.push({ content, lastRow: content.cell.row - group.start + content.cell.rowspan - 1, top: y, next: 0 });
      let need = isRowStarted ? 0 : group.emptyRowHeight;
      for (const cell of open) if (cell.lastRow === row && hasContentLeft(cell)) need = Math.max(need, cell.top + padding * 2 + heightLeft(cell) - y);
      if (y + need > limit + 0.001) {
        const movesWhole = !isRowStarted && need <= room.later;
        if (movesWhole && isFirst && !room.isPageStart && y === 0) return null;
        if (movesWhole && y > 0) {
          // The whole row goes to the next page, so its cells haven't started.
          open.length -= rows[row]!.length;
        } else {
          isRowStarted = true;
          y = Math.max(y, limit);
        }
        break;
      }
      y += need;
      const ended = row;
      for (const cell of open) if (cell.lastRow === ended) drawCell(piece, cell, y, cell.content.items.length, group, isFirst || room.hasEmptyCells);
      open = open.filter((cell) => cell.lastRow !== ended);
      row++;
      isRowStarted = false;
    }
    for (const cell of open) {
      let end = itemsWithin(cell, y - cell.top - padding * 2);
      const isStuck = end === cell.next && hasContentLeft(cell);
      if (isStuck && isFirst && !room.isPageStart && cell.content.cell.row === group.start) return null;
      // No page has more room than this one, so an item too tall for it is drawn past its end.
      if (isStuck && cell.top === 0 && y >= limit && (!isFirst || room.isPageStart)) end++;
      drawCell(piece, cell, y, end, group, isFirst || room.hasEmptyCells);
    }
    pieces.push({ height: y, layers: [{ node: null, paints: [...piece.backgrounds, ...piece.borders] }, ...piece.layers], links: piece.links, anchors: piece.anchors, headings: piece.headings });
  }
  return pieces;
}

const hasContentLeft = (cell: OpenCell) => cell.next < cell.content.items.length;

/** Height of the content not drawn yet, without the space above its first item. */
function heightLeft({ content: { items }, next }: OpenCell): number {
  const last = items[items.length - 1];
  return last ? last.top + last.fragment.height - items[next]!.top : 0;
}

/** Where to stop drawing the cell's items to stay within `height`, without parting lines that belong together if it can be helped. */
function itemsWithin({ content: { items }, next }: OpenCell, height: number): number {
  let fits = next;
  while (fits < items.length && items[fits]!.top + items[fits]!.fragment.height - items[next]!.top <= height + 0.01) fits++;
  let end = fits;
  while (end > next && end < items.length && items[end]!.fragment.keepWithPrevious) end--;
  return end > next ? end : fits;
}

interface PieceParts {
  readonly backgrounds: Paint[];
  readonly borders: Paint[];
  readonly layers: Layer[];
  readonly links: Fragment["links"][number][];
  readonly anchors: string[];
  readonly headings: NonNullable<Fragment["headings"]>[number][];
}

const newPiece = (): PieceParts => ({ backgrounds: [], borders: [], layers: [], links: [], anchors: [], headings: [] });

/** Draws the cell from its top in the piece to `bottom`, with its items up to `end`. */
function drawCell(piece: PieceParts, cell: OpenCell, bottom: number, end: number, { padding, isBorderless }: RowGroup, isDrawnEmpty: boolean): void {
  const { isHeader, x, width, items } = cell.content;
  const height = bottom - cell.top;
  if (height <= 0 || (end === cell.next && !isDrawnEmpty)) return;
  if (isHeader) piece.backgrounds.push({ kind: "rect", x, y: cell.top, width, height, color: colors.codeBackground, isArtifact: true });
  if (!isBorderless) piece.borders.push({ kind: "box", x, y: cell.top, width, height, lineWidth: 0.5, color: colors.tableBorder, isArtifact: true });
  const first = cell.next;
  for (let index = first; index < end; index++) {
    const { fragment, top, space } = items[index]!;
    const dy = cell.top + padding + top - items[first]!.top;
    for (const layer of fragment.layers) piece.layers.push({ node: layer.node, paints: layer.paints.map((paint) => shifted(paint, dy)) });
    for (const bar of fragment.quoteBars) {
      const barPaint: Paint = {
        kind: "line",
        x1: bar.x,
        y1: dy - (bar.joinsAbove && index > first ? space : 0),
        x2: bar.x,
        y2: dy + fragment.height,
        width: 2.5,
        color: bar.color,
        isArtifact: true,
      };
      piece.layers.push({ node: null, paints: [barPaint] });
    }
    for (const link of fragment.links) piece.links.push({ ...link, y: link.y + dy });
    for (const anchor of fragment.anchors) piece.anchors.push(anchor);
    if (isBorderless) for (const heading of fragment.headings ?? []) piece.headings.push({ ...heading, y: heading.y + dy });
  }
  cell.next = end;
}
