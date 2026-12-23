// A table block as a PowerPoint table (`a:tbl`), with its header cells, merged cells and column widths.
import { tableGrid, type Block, type GridCell, type TableGrid } from "@molat/engine";
import { el } from "../xml.ts";
import type { Box } from "./layout.ts";

/** The text of a cell, as the slide's text writer wants it. */
export interface CellText<L> {
  readonly lines: readonly L[];
  /** How wide each line is in average characters, for estimating its height; a line break inside a paragraph starts another. */
  readonly lengths: readonly number[];
}

export interface SlideTable<L> {
  readonly grid: TableGrid;
  readonly texts: ReadonlyMap<GridCell, CellText<L>>;
  /** The rows to show, by index: all of them, or on a slide the table goes on over, its header rows and some of the others. */
  readonly rows: readonly number[];
  /** The largest font size for it, so that every slide of a long table has the same. */
  readonly largestSize?: number;
}

const marginX = 91440;
const marginY = 45720;
/** EMU in a hundredth of a point. */
const emuPerSizeUnit = 127;
const lineHeight = 1.2;
/** About how wide a character is, in font sizes. */
export const characterWidth = 0.52;
const borderColor = "AFB8C1";
const headerFill = "F3F4F6";

/** The table read for a slide, or null when it has no cells or more than `maxSlots` places for them. `textOf` reads a cell. */
export function slideTable<L>(table: Block, maxSlots: number, textOf: (cell: Block) => CellText<L>): SlideTable<L> | null {
  const result = tableGrid(table);
  if (!result.ok) return null;
  const grid = result.value;
  if (grid.columnCount === 0 || grid.rows.length === 0 || grid.columnCount * grid.rows.length > maxSlots) return null;
  return { grid, texts: new Map(grid.cells.map((cell) => [cell, textOf(cell.block)])), rows: grid.rows.map((_, index) => index) };
}

/** Column widths that add up to `width`: in the proportions the table gives, a column without one taking the average of those that have one. */
function columnWidths(grid: TableGrid, width: number): number[] {
  const own = Array.from({ length: grid.columnCount }, (_, index) => {
    const value = grid.columns[index]?.attrs?.width;
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, 10_000) : null;
  });
  const given = own.filter((value) => value !== null);
  const average = given.length > 0 ? given.reduce((sum, value) => sum + value, 0) / given.length : 1;
  const shares = own.map((value) => value ?? average);
  const total = shares.reduce((sum, share) => sum + share, 0);
  return shares.map((share) => Math.max(1, Math.round((share / total) * width)));
}

/** The height of each row the table shows, by its index. */
function rowHeights<L>({ rows, texts }: SlideTable<L>, widths: readonly number[], size: number): Map<number, number> {
  const line = size * emuPerSizeUnit * lineHeight;
  const heights = new Map(rows.map((row) => [row, Math.round(line + marginY * 2)]));
  const spanning: [GridCell, number][] = [];
  for (const [cell, text] of texts) {
    let room = -marginX * 2;
    for (let column = cell.column; column < cell.column + cell.colspan; column++) room += widths[column]!;
    const perLine = Math.max(1, room / (size * emuPerSizeUnit * characterWidth));
    const lines = text.lengths.reduce((sum, length) => sum + Math.max(1, Math.ceil(length / perLine)), 0);
    const height = Math.round(lines * line + marginY * 2);
    if (cell.rowspan > 1) spanning.push([cell, height]);
    else heights.set(cell.row, Math.max(heights.get(cell.row)!, height));
  }
  // A cell over several rows shares their height; the last one is made taller when that isn't enough.
  for (const [cell, height] of spanning) {
    const last = cell.row + cell.rowspan - 1;
    let shared = 0;
    for (let row = cell.row; row <= last; row++) shared += heights.get(row)!;
    if (shared < height) heights.set(last, heights.get(last)! + height - shared);
  }
  return heights;
}

const sumOf = (heights: ReadonlyMap<number, number>): number => [...heights.values()].reduce((sum, height) => sum + height, 0);

/** About how high the table is, `width` wide with text of `size` hundredths of a point. */
export function tableHeight<L>(table: SlideTable<L>, width: number, size: number): number {
  if (size > (table.largestSize ?? size)) return Infinity;
  return sumOf(rowHeights(table, columnWidths(table.grid, width), size));
}

/**
 * The table in parts for several slides, set in `size`: the first part at most `first` high, the others `later`, each
 * under the table's header rows; a later part whose first row only fits without them goes without. It is never cut
 * through a cell that covers several rows, or inside a row, so a part with such a cell or a very tall row can be
 * higher. The first part is null when no row fits there.
 */
export function splitTable<L>(table: SlideTable<L>, width: number, size: number, first: number, later: number): (SlideTable<L> | null)[] {
  const { grid, texts } = table;
  const heights = rowHeights(table, columnWidths(grid, width), size);
  // Rows with a cell that started above them.
  const isInside = new Set<number>();
  for (const cell of texts.keys()) for (let row = cell.row + 1; row < cell.row + cell.rowspan; row++) isInside.add(row);
  let headerCount = 0;
  while (headerCount < grid.rows.length && grid.rows[headerCount]!.attrs?.header === true) headerCount++;
  const headerRows = table.rows.slice(0, headerCount);
  const headerHeight = headerRows.reduce((sum, row) => sum + heights.get(row)!, 0);
  // A header that takes much of the slide, or runs into the rows below it, is written once.
  const isRepeated = headerCount > 0 && headerCount < grid.rows.length && headerHeight <= later / 3 && !isInside.has(headerCount);
  const parts: number[][] = [[]];
  /** Parts without the header: their first row fits only on its own. */
  const isPlain = new Set<number>();
  let room = first;
  for (let start = isRepeated ? headerCount : 0; start < grid.rows.length; ) {
    let end = start + 1;
    while (isInside.has(end)) end++;
    const group = table.rows.slice(start, end);
    const height = group.reduce((sum, row) => sum + heights.get(row)!, 0);
    let above = isRepeated && parts[parts.length - 1]!.length === 0 ? headerHeight : 0;
    if (above + height > room && (parts[parts.length - 1]!.length > 0 || parts.length === 1)) {
      parts.push([]);
      room = later;
      continue;
    }
    if (above + height > room && height <= room && parts.slice(0, -1).some((rows) => rows.length > 0)) {
      isPlain.add(parts.length - 1);
      above = 0;
    }
    room -= above + height;
    parts[parts.length - 1]!.push(...group);
    start = end;
  }
  const partOf = new Map(parts.flatMap((rows, index) => rows.map((row) => [row, index] as const)));
  const shown = parts.map(() => new Map<GridCell, CellText<L>>());
  for (const [cell, text] of texts) {
    if (isRepeated && cell.row < headerCount) shown.forEach((each, index) => isPlain.has(index) || each.set(cell, text));
    else shown[partOf.get(cell.row)!]!.set(cell, text);
  }
  return parts.map((rows, index) => (rows.length === 0 ? null : { grid, texts: shown[index]!, rows: isRepeated && !isPlain.has(index) ? [...headerRows, ...rows] : rows, largestSize: size }));
}

/** The table as a `p:graphicFrame`. `linesXml` writes a cell's paragraphs. */
export function tableXml<L>(table: SlideTable<L>, box: Box, size: number, id: number, linesXml: (lines: readonly L[], isHeader: boolean) => string): string {
  const { grid, texts } = table;
  const widths = columnWidths(grid, box.cx);
  const heights = rowHeights(table, widths, size);
  const border = ["a:lnL", "a:lnR", "a:lnT", "a:lnB"].map((side) => el(side, { w: 6350 }, el("a:solidFill", undefined, el("a:srgbClr", { val: borderColor })))).join("");
  const properties = (isHeader: boolean) =>
    el("a:tcPr", { marL: marginX, marR: marginX, marT: marginY, marB: marginY }, border + (isHeader ? el("a:solidFill", undefined, el("a:srgbClr", { val: headerFill })) : el("a:noFill")));
  const [plain, header] = [properties(false), properties(true)];
  const empty = el("a:txBody", undefined, el("a:bodyPr") + el("a:lstStyle") + el("a:p", undefined, el("a:endParaRPr", { lang: "en-US", sz: size })));
  let rows = "";
  for (const rowIndex of table.rows) {
    let cells = "";
    for (let column = 0; column < grid.columnCount; column++) {
      const cell = grid.cellAt(rowIndex, column);
      if (!cell) {
        cells += el("a:tc", undefined, empty + plain);
        continue;
      }
      const isHeader = grid.rows[cell.row]!.attrs?.header === true || grid.columns[cell.column]?.attrs?.header === true || cell.block.type === "table_header";
      const isStart = cell.row === rowIndex && cell.column === column;
      const text = isStart ? el("a:txBody", undefined, el("a:bodyPr") + el("a:lstStyle") + (linesXml(texts.get(cell)!.lines, isHeader) || el("a:p", undefined, el("a:endParaRPr", { lang: "en-US", sz: size })))) : empty;
      cells += el(
        "a:tc",
        {
          rowSpan: cell.row === rowIndex && cell.rowspan > 1 ? cell.rowspan : undefined,
          gridSpan: cell.column === column && cell.colspan > 1 ? cell.colspan : undefined,
          hMerge: column > cell.column ? 1 : undefined,
          vMerge: rowIndex > cell.row ? 1 : undefined,
        },
        text + (isHeader ? header : plain),
      );
    }
    rows += el("a:tr", { h: heights.get(rowIndex)! }, cells);
  }
  const cy = sumOf(heights);
  return el(
    "p:graphicFrame",
    undefined,
    el("p:nvGraphicFramePr", undefined, el("p:cNvPr", { id, name: `Table ${id - 1}` }) + el("p:cNvGraphicFramePr", undefined, el("a:graphicFrameLocks", { noGrp: 1 })) + el("p:nvPr")) +
      el("p:xfrm", undefined, el("a:off", { x: box.x, y: box.y }) + el("a:ext", { cx: box.cx, cy })) +
      el(
        "a:graphic",
        undefined,
        el(
          "a:graphicData",
          { uri: "http://schemas.openxmlformats.org/drawingml/2006/table" },
          el("a:tbl", undefined, el("a:tblPr", { firstRow: grid.rows[table.rows[0]!]!.attrs?.header === true ? 1 : undefined }) + el("a:tblGrid", undefined, widths.map((w) => el("a:gridCol", { w })).join("")) + rows),
        ),
      ),
  );
}
