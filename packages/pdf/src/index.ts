// @molat/pdf: PDF export. Runs in Node, Bun, browsers and workers; no file system, no DOM.
export {
  checkExportSize,
  exportPdf,
  lineCost,
  maxBlockDepth,
  maxImageBytes,
  maxImageWork,
  maxImages,
  maxTextLength,
  pageSizes,
  PdfExportError,
  type PdfExportOptions,
  type PdfMargins,
  type SkippedImage,
} from "./export.ts";
export { drawEmoji, emojiTimeoutMs, maxEmoji, type LoadEmoji } from "./emoji.ts";
export { exportSlidesPdf, slidePageSize, type SlidesPdfOptions } from "./slides.ts";
export type { ImageSkipReason } from "./layout/blocks.ts";
export { maxCharts } from "./layout/chart.ts";
export type { PdfFonts } from "./fonts/faces.ts";
export { PdfFontError } from "./fonts/opentype.ts";
export { imageWork, imageWorkPerImage, maxJpegPixels, maxPixels, maxPngChunks, maxPngExpansion, type ImageBytes } from "./image.ts";
