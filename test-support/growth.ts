// Checks that work grows linearly with its input, by timing it at one size and at 8x that size.
// Linear work takes about 8x the time; work that rescans grows 64x. A ratio is steadier than an
// absolute time on a busy runner, but only when both sizes behave the same under the garbage
// collector: pick sizes that are both past its young generation for inputs that build large trees.
import { timeFastest } from "./time-budget.ts";

/** The most the time may grow for 8x the input. */
export const LINEAR_LIMIT = 16;

export interface Growth {
  /** `largeMs` over `smallMs`, with `smallMs` counted as at least 1 ms. */
  readonly ratio: number;
  /** The fastest run of each size seen. */
  readonly smallMs: number;
  readonly largeMs: number;
  /** How many rounds ran: more than one means a round came out at or over the limit. */
  readonly rounds: number;
  /** The numbers, for an assertion message: `expect(growth.ratio, growth.text)`. */
  readonly text: string;
}

export interface GrowthOptions {
  /** The ratio to get under; more rounds run until one does. */
  readonly limit?: number;
  readonly maxRounds?: number;
  /** No round starts once the time so far plus the last round's would pass this. */
  readonly deadlineMs?: number;
}

/**
 * Times `small` and `large`, after one warm-up run of `small`. A round runs each three times and
 * keeps the fastest, so one slow run can't move the ratio. If a round comes out at or over the
 * limit (a loaded runner can slow every run of one size at once), more rounds run and the fastest
 * runs of all are kept; work that grows faster than its input is slow in every round. Each run's
 * result is dropped at once, so the last one isn't traced by the collector during the next run.
 * When more than one round ran, the numbers are logged, so CI shows how close it came.
 */
export function measureGrowth(small: () => unknown, large: () => unknown, options: GrowthOptions = {}): Growth {
  const { limit = LINEAR_LIMIT, maxRounds = 4, deadlineMs = 12_000 } = options;
  const runSmall = (): void => void small();
  const runLarge = (): void => void large();
  const start = performance.now();
  runSmall();
  let smallMs = Infinity;
  let largeMs = Infinity;
  let ratio = Infinity;
  let rounds = 0;
  let roundMs = 0;
  while (rounds < maxRounds && ratio >= limit) {
    if (rounds > 0 && performance.now() - start + roundMs > deadlineMs) break;
    const roundStart = performance.now();
    smallMs = Math.min(smallMs, timeFastest(runSmall).ms);
    largeMs = Math.min(largeMs, timeFastest(runLarge).ms);
    ratio = largeMs / Math.max(smallMs, 1);
    rounds++;
    roundMs = performance.now() - roundStart;
  }
  const text = `large ${largeMs.toFixed(1)} ms / small ${smallMs.toFixed(1)} ms = ${ratio.toFixed(1)}x, limit ${limit}, after ${rounds} round${rounds === 1 ? "" : "s"}`;
  if (rounds > 1) console.warn(`growth took more than one round: ${text}`);
  return { ratio, smallMs, largeMs, rounds, text };
}
