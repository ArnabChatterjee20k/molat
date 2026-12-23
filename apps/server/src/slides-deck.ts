// Writes one slide deck for write-slides.ts: an encoded Yjs state on stdin, the .pptx file on stdout.
import { buffer } from "node:stream/consumers";
import * as Y from "yjs";
import type { LoadChartFile } from "@molat/charts";
import { exportPptx } from "@molat/convert";
import { defaultSchemaSpec, type Doc } from "@molat/engine";
import { checkExportSize, PdfExportError } from "@molat/pdf";
import { readDoc } from "@molat/sync";
import { publicChartFiles } from "./chart-files.ts";
import { refusalExitCodes, type SlidesOptions } from "./slides-writer.ts";

/** On its own, so the Y.Doc can be freed before the deck is written. */
async function readDocument(): Promise<Doc> {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, await buffer(process.stdin));
  return readDoc(ydoc, defaultSchemaSpec);
}

/** Writes the deck. `loadChartFile` is used only when the options ask for chart files. */
export async function writeSlides({ hasChartFiles, ...options }: SlidesOptions, loadChartFile: LoadChartFile = publicChartFiles()): Promise<void> {
  const doc = await readDocument();
  try {
    // The same caps as the PDF exports: nesting and text that layout and writing pay for.
    checkExportSize(doc);
  } catch (error) {
    if (!(error instanceof PdfExportError)) throw error;
    process.exitCode = refusalExitCodes[error.code];
    return;
  }
  process.stdout.write(await exportPptx(doc, { ...options, ...(hasChartFiles ? { loadChartFile } : {}) }));
}
