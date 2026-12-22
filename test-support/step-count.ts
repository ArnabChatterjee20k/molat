// Counts the work code does, to check that it grows linearly with its input. The count is how often
// each function, loop body and branch ran, as V8's own coverage reports it, plus the characters that
// `indexOf`, `lastIndexOf` and `includes` looked at. It is the same on every machine to within a few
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

/**
 * Loads modules so that countSteps sees inside their functions: V8 counts only the loops and
 * branches of functions it first ran after counting started. So import the code under test through
 * this, never with a static import in the same file.
 */
export function loadCounted<T>(load: () => Promise<T>): Promise<T> {
  if (!session) {
    session = new Session();
    session.connect();
    session.post("Profiler.enable");
    session.post("Profiler.startPreciseCoverage", { callCount: true, detailed: true });
  }
  return load();
}

/** How many steps `run` takes in this repo's code. Throws when none were seen. */
export function countSteps(run: () => unknown): number {
  takeCounts();
  const scans = countScans(run);
  let steps = 0;
  for (const script of takeCounts()) {
    if (!isOurs(script.url)) continue;
    for (const { ranges } of script.functions) for (const range of ranges) steps += range.count;
  }
  if (steps === 0) throw new Error("No steps were counted: load the code under test with loadCounted.");
  return steps + scans;
}

/** How many times the steps of `small` those of `large` are. */
export function measureGrowth(small: () => unknown, large: () => unknown, limit = LINEAR_LIMIT): Growth {
  const smallSteps = countSteps(small);
  const largeSteps = countSteps(large);
  const ratio = largeSteps / smallSteps;
  return { ratio, text: `large ${largeSteps} steps / small ${smallSteps} steps = ${ratio.toFixed(1)}x, limit ${limit}` };
}

const isOurs = (url: string): boolean => url !== "" && !url.startsWith("node:") && !url.includes("/node_modules/") && !url.includes("/test-support/step-count.ts");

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

/** Runs `run` and returns how many characters the built-in string searches in it looked at. */
function countScans(run: () => unknown): number {
  const { indexOf, lastIndexOf, includes } = String.prototype;
  let scanned = 0;
  String.prototype.indexOf = function (this: string, needle: string, from = 0): number {
    const found = indexOf.call(this, needle, from);
    scanned += Math.max(0, (found === -1 ? this.length : found) - Math.max(0, from));
    return found;
  };
  String.prototype.lastIndexOf = function (this: string, needle: string, from = this.length): number {
    const found = lastIndexOf.call(this, needle, from);
    scanned += Math.max(0, Math.min(from, this.length) - Math.max(0, found));
    return found;
  };
  String.prototype.includes = function (this: string, needle: string, from = 0): boolean {
    return this.indexOf(needle, from) !== -1;
  };
  try {
    run();
  } finally {
    Object.assign(String.prototype, { indexOf, lastIndexOf, includes });
  }
  return scanned;
}
