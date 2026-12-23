// How long a worst-case input test may take, in milliseconds. CI machines are quieter than the
// shared local machine, so the local budget is looser. MOLAT_TIME_BUDGET_MS overrides both.
export function timeBudgetMs(): number {
  const configured = Number(process.env.MOLAT_TIME_BUDGET_MS);
  if (Number.isInteger(configured) && configured > 0) return configured;
  return process.env.CI ? 500 : 2000;
}

// The CPU time this process has used, in milliseconds (`threadCpuUsage` only moves in steps of 4 ms).
function cpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

// Runs `fn` several times and returns the fastest run's time in milliseconds, plus the result of
// the last run. A loaded CI runner slows one run; a real regression (a quadratic scan, say) is
// slow on every run, so the minimum separates the two. Call `fn` once yourself first as a warm-up.
// `fn` doesn't wait for anything, so time it spent off the CPU, while other processes ran, isn't its
// own: a run counts as its elapsed time or its CPU time, whichever is less.
export function timeFastest<T>(fn: () => T, runs = 3): { ms: number; value: T } {
  let ms = Infinity;
  let value!: T;
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    const cpuStart = cpuMs();
    value = fn();
    ms = Math.min(ms, performance.now() - start, cpuMs() - cpuStart);
  }
  return { ms, value };
}

// The same for work that returns a promise. Such work may wait, for a timer or a socket, and a wait that
// lasts too long is something to catch, so a run counts as its elapsed time.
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

// For work that returns a promise but only computes: like `timeFastest`, it leaves out time spent off the
// CPU. Don't use it where a wait, a retry or another process's work is part of what the test guards.
export async function timeFastestComputing<T>(fn: () => Promise<T>, runs = 3): Promise<{ ms: number; value: T }> {
  let ms = Infinity;
  let value!: T;
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    const cpuStart = cpuMs();
    value = await fn();
    ms = Math.min(ms, performance.now() - start, cpuMs() - cpuStart);
  }
  return { ms, value };
}
