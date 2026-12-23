// Writes slide decks in a separate process, one per download, so a large document can't hold up the rooms. Not a worker
// thread: on Node 24 a thread that reaches its heap limit can abort the whole server, and an operator's
// --max-old-space-size turns the thread's limit off.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { PptxExportOptions } from "@molat/convert";

export interface SlidesWriterLimits {
  /** Decks written at once. Each may use about `maxHeapMb`, plus the file it builds. Default 1. */
  maxConcurrent?: number;
  /** Downloads that may wait for their turn; past it a download is refused as `busy`. Default 8. */
  maxQueued?: number;
  /** Longest one download may keep its turn, in ms: loading the document, writing the deck and `confirm`. Default 30 s. */
  timeoutMs?: number;
  /** JavaScript heap of the process that writes a deck, in MiB. Default 256: a full-size text document needs about half. */
  maxHeapMb?: number;
  /** Largest file written, in bytes. Default 32 MiB. */
  maxOutputBytes?: number;
}

export interface SlidesOptions extends Pick<PptxExportOptions, "headingLevel" | "notesType"> {
  /** Fetches the data of charts that keep it in an uploaded file, from public addresses. Without it they are written as their title. */
  readonly hasChartFiles?: boolean;
}

/** Why no deck was written. `stalled`: time ran out in `readState` or `confirm`. `cancelled`: the caller's signal aborted. `closed`: the server is shutting down. */
export type SlidesWriteFailure = "too_large" | "too_deep" | "output_too_large" | "too_slow" | "stalled" | "out_of_memory" | "crashed" | "busy" | "cancelled" | "closed";

export class SlidesWriteError extends Error {
  readonly code: SlidesWriteFailure;

  constructor(code: SlidesWriteFailure, message: string = code) {
    super(message);
    this.code = code;
  }
}

export interface SlidesWriter {
  /**
   * Writes a document as a .pptx file, or rejects with a `SlidesWriteError`. `readState` gives the document as an encoded
   * Yjs state; it is called when the download's turn comes, so waiting downloads hold no document.
   * `confirm` runs once the deck is written, before it is handed over. What either throws is passed on.
   */
  write(readState: () => Promise<Uint8Array>, options: SlidesOptions, signal: AbortSignal, confirm?: () => Promise<void>): Promise<Uint8Array>;
  /** Refuses new work, and ends what is waiting and running. */
  close(): void;
}

export const defaultMaxSlidesBytes = 32 * 1024 * 1024;
/** How write-slides.ts says that the document is over the export caps. Clear of the exit codes Node uses itself. */
export const refusalExitCodes = { too_large: 64, too_deep: 65 } as const;
/** How much of a failed process's error output is kept for the log. */
const maxErrorLength = 2000;

/** `program` is what each process runs. */
export function createSlidesWriter(limits: SlidesWriterLimits = {}, program: string = fileURLToPath(new URL("./write-slides.ts", import.meta.url))): SlidesWriter {
  const { maxConcurrent = 1, maxQueued = 8, timeoutMs = 30_000, maxHeapMb = 256, maxOutputBytes = defaultMaxSlidesBytes } = limits;
  const closing = new AbortController();
  /** Starts each waiting download, longest wait first. */
  const waiting = new Set<() => void>();
  let running = 0;

  async function write(readState: () => Promise<Uint8Array>, options: SlidesOptions, signal: AbortSignal, confirm?: () => Promise<void>): Promise<Uint8Array> {
    const stopped = AbortSignal.any([signal, closing.signal]);
    if (stopped.aborted) throw stopError();
    if (running < maxConcurrent) running++;
    else if (waiting.size >= maxQueued) throw new SlidesWriteError("busy");
    else await turn(stopped);
    const timeUp = new AbortController();
    const deadline = setTimeout(() => timeUp.abort(), timeoutMs);
    const ended = AbortSignal.any([stopped, timeUp.signal]);
    const endedDuring = (late: "too_slow" | "stalled") => (stopped.aborted ? stopError() : new SlidesWriteError(late));
    try {
      const state = await orEnded(readState, ended, () => endedDuring("stalled"));
      const bytes = await run(state, options, ended, () => endedDuring("too_slow"));
      if (confirm) await orEnded(confirm, ended, () => endedDuring("stalled"));
      return bytes;
    } finally {
      clearTimeout(deadline);
      // The turn passes straight to the next download, so `running` counts it all along.
      const [next] = waiting;
      if (next) next();
      else running--;
    }
  }

  function stopError(): SlidesWriteError {
    return new SlidesWriteError(closing.signal.aborted ? "closed" : "cancelled");
  }

  function turn(stopped: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const start = () => {
        waiting.delete(start);
        stopped.removeEventListener("abort", stop);
        resolve();
      };
      const stop = () => {
        waiting.delete(start);
        reject(stopError());
      };
      waiting.add(start);
      stopped.addEventListener("abort", stop, { once: true });
    });
  }

  /** What `work` gives, or a rejection as soon as `ended` aborts. */
  function orEnded<T>(work: () => Promise<T>, ended: AbortSignal, reason: () => SlidesWriteError): Promise<T> {
    return new Promise((resolve, reject) => {
      if (ended.aborted) return reject(reason());
      const stop = () => reject(reason());
      ended.addEventListener("abort", stop, { once: true });
      work().then(resolve, reject).finally(() => ended.removeEventListener("abort", stop));
    });
  }

  function run(state: Uint8Array, options: SlidesOptions, ended: AbortSignal, reason: () => SlidesWriteError): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      if (ended.aborted) return reject(reason());
      // Flags given here win over NODE_OPTIONS. The process reads an untrusted document, so it gets none of the server's
      // environment, which holds its secrets.
      const child = spawn(process.execPath, [`--max-old-space-size=${maxHeapMb}`, "--max-semi-space-size=16", program, JSON.stringify(options), String(process.pid)], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
      let failure: SlidesWriteError | undefined;
      child.on("error", (error) => reject(new SlidesWriteError("crashed", error.message)));
      // Out of file descriptors: there is no process and no pipes, only the error above.
      if (!child.stdout) return;
      const fail = (error: SlidesWriteError) => {
        failure ??= error;
        child.kill("SIGKILL");
      };
      const stop = () => fail(reason());
      ended.addEventListener("abort", stop, { once: true });
      const chunks: Buffer[] = [];
      let length = 0;
      let errors = "";
      child.stdout.on("data", (chunk: Buffer) => {
        length += chunk.byteLength;
        if (length > maxOutputBytes) return fail(new SlidesWriteError("output_too_large"));
        chunks.push(chunk);
      });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        if (errors.length < maxErrorLength) errors += chunk.slice(0, maxErrorLength - errors.length);
      });
      // Fires once the process is gone and its output is read.
      child.on("close", (exitCode, endedBy) => {
        ended.removeEventListener("abort", stop);
        if (failure) return reject(failure);
        if (exitCode === 0) return resolve(Buffer.concat(chunks, length));
        if (exitCode === refusalExitCodes.too_large) return reject(new SlidesWriteError("too_large"));
        if (exitCode === refusalExitCodes.too_deep) return reject(new SlidesWriteError("too_deep"));
        // V8 aborts at its heap limit; the system kills when the machine or container runs out.
        if (endedBy === "SIGABRT" || endedBy === "SIGKILL") return reject(new SlidesWriteError("out_of_memory", errors));
        reject(new SlidesWriteError("crashed", `exit code ${exitCode}, signal ${endedBy}: ${errors}`));
      });
      // A process that ends before reading everything closes the pipe; its exit says why.
      child.stdin.on("error", () => {});
      child.stdin.end(state);
    });
  }

  return { write, close: () => closing.abort() };
}
