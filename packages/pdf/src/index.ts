// @molat/pdf: PDF export. Runs in Node, Bun, browsers and workers; no file system, no DOM.
export {
  exportPdf,
  lineCost,
  maxBlockDepth,
  maxImageBytes,
  maxImagePixels,
  maxTextLength,
  pageSizes,
  PdfExportError,
  type PdfExportOptions,
  type PdfMargins,
  type SkippedImage,
} from "./export.ts";
export type { ImageSkipReason } from "./layout/blocks.ts";
export type { PdfFonts } from "./fonts/faces.ts";
export { PdfFontError } from "./fonts/truetype.ts";
export { maxPixels, type ImageBytes } from "./image.ts";
