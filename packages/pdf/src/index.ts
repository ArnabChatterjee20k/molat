// @molat/pdf: PDF export. Runs in Node, Bun, browsers and workers; no file system, no DOM.
export { exportPdf, maxBlockDepth, maxImageBytes, maxImagePixels, maxTextLength, pageSizes, PdfExportError, type PdfExportOptions, type PdfMargins } from "./export.ts";
export type { PdfFonts } from "./fonts/faces.ts";
export { PdfFontError } from "./fonts/truetype.ts";
export type { ImageBytes } from "./image.ts";
