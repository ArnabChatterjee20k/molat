// How long a worst-case input test may take, in milliseconds. CI machines are quieter than the
// shared local machine, so the local budget is looser. MOLAT_TIME_BUDGET_MS overrides both.
export function timeBudgetMs(): number {
  const configured = Number(process.env.MOLAT_TIME_BUDGET_MS);
  if (Number.isInteger(configured) && configured > 0) return configured;
  return process.env.CI ? 500 : 2000;
}

// Runs `fn` several times and returns the fastest elapsed time in milliseconds, plus the result of
// the last run. A loaded CI runner slows one run; a real regression (a quadratic scan, say) is
// slow on every run, so the minimum separates the two. Call `fn` once yourself first as a warm-up.
export function timeFastest<T>(fn: () => T, runs = 3): { ms: number; value: T } {
  let ms = Infinity;
  let value!: T;
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    value = fn();
    ms = Math.min(ms, performance.now() - start);
  }
  return { ms, value };
}

// The same for work that returns a promise.
export async function timeFastestAsync<T>(fn: () => Promise<T>, runs = 3): Promise<{ ms: number; value: T }> {
  let ms = Infinity;
  let value!: T;
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    value = await fn();
    ms = Math.min(ms, performance.now() - start);
  }
  return { ms, value };
}
