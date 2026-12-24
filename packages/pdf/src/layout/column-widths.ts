// How wide a table's columns are, so that numbers and words aren't cut in two while there is room for them.
import type { Block, TableGrid } from "@molat/engine";
import type { FontSet } from "../fonts/faces.ts";
import { longestWordWidth, type TextBlockStyle } from "./lines.ts";

/** Longest word a column is made wider for, in multiples of the text size. A longer one, such as a web address, is cut. */
const longestKeptWord = 14;
/** The smallest a table's text gets to keep its words whole, as a part of the body text's size. */
const smallestScale = 0.65;
/** Text isn't made smaller than this, in points: a table in a table in a table would get too small to read. */
const smallestText = 5.5;

export interface ColumnWidths {
  readonly widths: readonly number[];
  /** What the table's text and spaces are multiplied by: 1, or less when its words wouldn't fit side by side. */
  readonly scale: number;
}

/**
 * Each column has its own width, or an equal share of the room the others leave, squeezed to fit `width`. Then a column
 * too narrow for its longest word gets the room that is left, and what the other columns can spare.
 * `floor` is the narrowest a column gets, `longestWords` what each needs, with its padding, at `textSize`.
 */
export function columnWidths(grid: TableGrid, width: number, floor: number, longestWords: readonly number[], textSize: number, pointsPerPixel: number): ColumnWidths {
  const own = Array.from({ length: grid.columnCount }, (_, index): number | null => {
    const given = grid.columns[index]?.attrs?.width;
    return typeof given === "number" && Number.isFinite(given) && given > 0 ? given * pointsPerPixel : null;
  });
  const fixed = own.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const autoCount = own.filter((value) => value === null).length;
  const share = autoCount > 0 ? Math.max(floor, (width - fixed) / autoCount) : 0;
  let widths = own.map((value) => value ?? share);
  const total = sumOf(widths);
  if (total > width) widths = widths.map((value) => (value * width) / total);

  const needed = widths.map((_, index) => Math.max(floor, longestWords[index] ?? 0));
  const neededTotal = sumOf(needed);
  if (neededTotal > width) {
    // Smaller text first: a word cut in two reads worse. Past the smallest, words are cut as in any narrow column.
    const scale = Math.min(1, Math.max(smallestScale, smallestText / textSize, width / neededTotal));
    // Every column has its floor, and what is left goes to those with longer words.
    const least = floor * scale;
    const left = Math.max(0, width - least * needed.length) / Math.max(neededTotal - floor * needed.length, 1e-6);
    return { widths: needed.map((value) => least + (value - floor) * left), scale };
  }
  const lacking = widths.reduce((sum, value, index) => sum + Math.max(0, needed[index]! - value), 0);
  if (lacking === 0) return { widths, scale: 1 };
  const spare = widths.reduce((sum, value, index) => sum + Math.max(0, value - needed[index]!), 0);
  const taken = spare > 0 ? Math.min(1, Math.max(0, lacking - Math.max(0, width - sumOf(widths))) / spare) : 0;
  return { widths: widths.map((value, index) => (value < needed[index]! ? needed[index]! : value - (value - needed[index]!) * taken)), scale: 1 };
}

const sumOf = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0);

/** The width of the longest word in the text right in a cell, up to a limit. Lists, quotes and tables in it are left out: they may be cut. */
export function longestWordIn(blocks: readonly Block[], style: TextBlockStyle, fonts: FontSet): number {
  let longest = 0;
  for (const block of blocks) if (block.type === "paragraph") longest = Math.max(longest, longestWordWidth(block.content ?? [], style, fonts));
  return Math.min(longest, style.size * longestKeptWord);
}
