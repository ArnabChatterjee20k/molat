// What the document writers share: sizes of pictures and columns, and the text an inline shows.
import type { Block, Inline, TableGrid } from "@molat/engine";
import { isTextRun } from "@molat/engine";
import { texOf } from "@molat/engine/math";
import { emuPerPixel, maxImageHeight, maxImageWidth } from "./docx/conventions.ts";
import { escapeText } from "./xml.ts";

export function headingLevel(block: Pick<Block, "attrs">): number {
  const level = block.attrs?.level;
  return typeof level === "number" && level >= 1 && level <= 6 ? Math.floor(level) : 1;
}

/** The text an inline shows: a run's text, a mention's "@label", a formula's TeX, another atom's label. */
export function inlineText(inline: Inline): string {
  if (isTextRun(inline)) return inline.text;
  if (inline.type === "math") return texOf(inline.attrs);
  const { text, label } = inline.attrs ?? {};
  const shown = typeof text === "string" ? text : typeof label === "string" ? label : "";
  return shown && inline.type === "mention" ? `@${shown}` : shown;
}

export const isHardBreak = (inline: Inline): boolean => !isTextRun(inline) && inline.type === "hard_break";

// ---- Pictures ----

/**
 * A picture's size in EMUs, finite and at least 1: scaled down, keeping its shape, to the page's text width and height.
 * Sizes are divided before they are multiplied, so huge ones never overflow to Infinity.
 */
export function pictureExtent(width: number, height: number): { cx: number; cy: number } {
  let w = Math.min(width, Number.MAX_VALUE);
  let h = Math.min(height, Number.MAX_VALUE);
  if (w > maxImageWidth) {
    h *= maxImageWidth / w;
    w = maxImageWidth;
  }
  if (h > maxImageHeight) {
    w *= maxImageHeight / h;
    h = maxImageHeight;
  }
  return { cx: Math.max(1, Math.round(w * emuPerPixel)), cy: Math.max(1, Math.round(h * emuPerPixel)) };
}

const isPositiveSize = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** An image block's size in CSS pixels: its own, completed by its file's shape. */
export function pictureSize(block: Block, natural: { width: number; height: number } | null): { width: number; height: number } {
  const attrs = block.attrs ?? {};
  const ownWidth = isPositiveSize(attrs.width) ? attrs.width : undefined;
  const ownHeight = isPositiveSize(attrs.height) ? attrs.height : undefined;
  const naturalWidth = natural && isPositiveSize(natural.width) ? natural.width : undefined;
  const naturalHeight = natural && isPositiveSize(natural.height) ? natural.height : undefined;
  if (ownWidth === undefined && ownHeight === undefined) return { width: naturalWidth ?? 300, height: naturalHeight ?? 150 };
  if (ownWidth === undefined) return { width: naturalWidth && naturalHeight ? ownHeight! * (naturalWidth / naturalHeight) : ownHeight!, height: ownHeight! };
  return { width: ownWidth, height: ownHeight ?? (naturalWidth && naturalHeight ? ownWidth * (naturalHeight / naturalWidth) : ownWidth) };
}

// ---- Tables ----

/** Width of the text area of the pages we write, in twips. Columns without a width share what the others leave. */
const textWidthTwips = 9360;
const twipsPerPixel = 15;
/** Narrowest a column without a width may be made, in twips. */
const minColumnTwips = 720;

/** Column widths in twips: a column's own width, or an equal share of what the text area has left. */
export function columnTwips(grid: TableGrid): number[] {
  const own = Array.from({ length: grid.columnCount }, (_, index): number | null => {
    const width = grid.columns[index]?.attrs?.width;
    return typeof width === "number" && width > 0 ? Math.max(1, Math.round(width * twipsPerPixel)) : null;
  });
  const fixed = own.reduce<number>((sum, width) => sum + (width ?? 0), 0);
  const autoCount = own.filter((width) => width === null).length;
  const share = autoCount > 0 ? Math.max(minColumnTwips, Math.floor((textWidthTwips - fixed) / autoCount)) : 0;
  return own.map((width) => width ?? share);
}

/** What is written for an image that can't be: its alt text, or "Image" without one, so the reader knows one was there. Empty for an image with no picture. */
export function pictureName(image: Block): string {
  const { src, alt } = image.attrs ?? {};
  const label = typeof alt === "string" && escapeText(alt).trim() ? alt.replace(/\s+/g, " ").trim() : "";
  return label || (src ? "Image" : "");
}
