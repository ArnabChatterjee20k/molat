// The program that writes one slide deck, run by slides-writer.ts: an encoded Yjs state on stdin, the options as JSON
// and the server's process id as arguments, the .pptx file on stdout. A document over the export caps ends it with one of `refusalExitCodes`.
import { writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import * as Y from "yjs";
import { exportPptx } from "@molat/convert";
import { defaultSchemaSpec, type Doc } from "@molat/engine";
import { checkExportSize, PdfExportError } from "@molat/pdf";
import { readDoc } from "@molat/sync";
import type { LoadChartFile } from "@molat/charts";
import { publicChartFiles } from "./chart-files.ts";
import { refusalExitCodes, type SlidesOptions } from "./slides-writer.ts";

// The rooms come first, for the processor and when memory runs out. Neither is needed to write the deck.
for (const yieldToRooms of [() => setPriority(10), () => writeFileSync("/proc/self/oom_score_adj", "1000")]) {
  try {
    yieldToRooms();
  } catch {
    // The server already runs at a lower priority, or this is not Linux.
  }
}

// Ends this process within a second of its server ending; from a thread, because writing a deck never yields.
new Worker(`setInterval(() => process.ppid !== ${Number(process.argv[3])} && process.kill(process.pid, "SIGKILL"), 500);`, { eval: true }).unref();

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

if (process.argv[1] === fileURLToPath(import.meta.url)) await writeSlides(JSON.parse(process.argv[2]!) as SlidesOptions);
