// Counts the work code does, to check that it grows linearly with its input. The count is how often
// each function, loop body and branch ran, as V8's own coverage reports it, plus the characters and
// array items that `indexOf`, `lastIndexOf` and `includes` looked at. It is the same on every machine to within a few
// percent, however loaded, where a time also measures the garbage collector and the other test
// workers. It doesn't see the work inside regular expressions and other built-ins (`slice`, `join`):
// the tests against `timeBudgetMs()` cover those.
import { type Profiler, Session } from "node:inspector";

/** The most the steps may grow for 8x the input: linear work gives about 8x, a rescan up to 64x. */
export const LINEAR_LIMIT = 10;

export interface Growth {
  readonly ratio: number;
  /** The numbers, for an assertion message: `expect(growth.ratio, growth.text)`. */
  readonly text: string;
}

let session: Session | undefined;
let countedPackages: readonly string[] = [];

/**
 * Loads modules so that countSteps sees inside their functions: V8 counts only the loops and
 * branches of functions it first ran after counting started. So import the code under test through
 * this, never with a static import in the same file.
 *
 * `packages` names installed packages whose steps count too, for code that has to use one in a way
 * that doesn't make it walk everything. A static import of those is fine, as long as nothing runs them first.
 */
export function loadCounted<T>(load: () => Promise<T>, packages: readonly string[] = []): Promise<T> {
  countedPackages = packages;
  if (!session) {
    session = new Session();
    session.connect();
    session.post("Profiler.enable");
    session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
  }
  return load();
}

/** How many steps `run` takes in this repo's code (and in the packages `loadCounted` was given). Throws when none were seen. */
export function countSteps(run: () => unknown): number {
  takeCounts();
  const scans = startCountingScans();
  try {
    run();
  } finally {
    scans.stop();
  }
  return takeSteps() + scans.counted();
}

/** The same for work that returns a promise. It counts until the promise settles, so nothing else may run meanwhile. */
export async function countStepsAsync(run: () => Promise<unknown>): Promise<number> {
  takeCounts();
  const scans = startCountingScans();
  try {
    await run();
  } finally {
    scans.stop();
  }
  return takeSteps() + scans.counted();
}

/** The steps in the code that counts since the counts were last taken. */
function takeSteps(): number {
  let steps = 0;
  for (const script of takeCounts()) {
    if (!isCounted(script.url)) continue;
    for (const { ranges } of script.functions) for (const range of ranges) steps += range.count;
  }
  if (steps === 0) throw new Error("No steps were counted: load the code under test with loadCounted.");
  return steps;
}

/** How many times the steps of `small` those of `large` are. */
export function measureGrowth(small: () => unknown, large: () => unknown, limit = LINEAR_LIMIT): Growth {
  return growthOf(countSteps(small), countSteps(large), limit);
}

/** The same for work that returns a promise. */
export async function measureGrowthAsync(small: () => Promise<unknown>, large: () => Promise<unknown>, limit = LINEAR_LIMIT): Promise<Growth> {
  return growthOf(await countStepsAsync(small), await countStepsAsync(large), limit);
}

function growthOf(smallSteps: number, largeSteps: number, limit: number): Growth {
  const ratio = largeSteps / smallSteps;
  return { ratio, text: `large ${largeSteps} steps / small ${smallSteps} steps = ${ratio.toFixed(1)}x, limit ${limit}` };
}

const isCounted = (url: string): boolean =>
  url !== "" &&
  !url.startsWith("node:") &&
  !url.includes("/test-support/step-count.ts") &&
  (!url.includes("/node_modules/") || countedPackages.some((name) => url.includes(`/node_modules/${name}/`)));

/** The counts since the last call. The session is in this process, so it answers before `post` returns. */
function takeCounts(): Profiler.ScriptCoverage[] {
  let counts: Profiler.ScriptCoverage[] | undefined;
  session?.post("Profiler.takePreciseCoverage", (error, answer) => {
    if (error) throw error;
    counts = answer.result;
  });
  if (!counts) throw new Error("Counting hasn't started: load the code under test with loadCounted.");
  return counts;
}

/** Counts how many characters and array items the built-in searches look at, until `stop` puts them back. */
function startCountingScans(): { readonly stop: () => void; readonly counted: () => number } {
  const text = String.prototype;
  const list = Array.prototype;
  const { indexOf, lastIndexOf, includes } = text;
  const { indexOf: listIndexOf, lastIndexOf: listLastIndexOf, includes: listIncludes } = list;
  let scanned = 0;
  // Counted from the start of the search to what it found, or to the end.
  const forward = (length: number, from: number, found: number): void => {
    const start = from < 0 ? Math.max(0, length + from) : from;
    scanned += Math.max(0, (found === -1 ? length : found) - start);
  };
  text.indexOf = function (this: string, needle: string, from = 0): number {
    const found = indexOf.call(this, needle, from);
    forward(this.length, Math.max(0, from), found);
    return found;
  };
  text.lastIndexOf = function (this: string, needle: string, from = this.length): number {
    const found = lastIndexOf.call(this, needle, from);
    scanned += Math.max(0, Math.min(from, this.length) - Math.max(0, found));
    return found;
  };
  text.includes = function (this: string, needle: string, from = 0): boolean {
    return this.indexOf(needle, from) !== -1;
  };
  list.indexOf = function (this: unknown[], item: unknown, from = 0): number {
    const found = listIndexOf.call(this, item, from);
    forward(this.length, from, found);
    return found;
  };
  list.lastIndexOf = function (this: unknown[], item: unknown, from = this.length - 1): number {
    const found = listLastIndexOf.call(this, item, from);
    const start = from < 0 ? this.length + from : Math.min(from, this.length - 1);
    scanned += Math.max(0, start - Math.max(0, found));
    return found;
  };
  list.includes = function (this: unknown[], item: unknown, from = 0): boolean {
    const isFound = listIncludes.call(this, item, from);
    // NaN is found by `includes` only, so for it this counts as a full scan.
    forward(this.length, from, isFound ? listIndexOf.call(this, item, from) : -1);
    return isFound;
  };
  const stop = (): void => {
    Object.assign(text, { indexOf, lastIndexOf, includes });
    list.indexOf = listIndexOf;
    list.lastIndexOf = listLastIndexOf;
    list.includes = listIncludes;
  };
  return { stop, counted: () => scanned };
}
