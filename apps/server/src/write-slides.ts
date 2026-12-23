// The program that writes one slide deck, run by slides-writer.ts: an encoded Yjs state on stdin, the options as JSON
// and the server's process id as arguments, the .pptx file on stdout. A document over the export caps ends it with one of `refusalExitCodes`.
import { writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { Worker } from "node:worker_threads";
import { writeSlides } from "./slides-deck.ts";
import type { SlidesOptions } from "./slides-writer.ts";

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

await writeSlides(JSON.parse(process.argv[2]!) as SlidesOptions);
