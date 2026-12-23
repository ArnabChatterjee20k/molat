import { afterEach, describe, expect, it, vi } from "vitest";
import { timeBudgetMs, timeFastest, timeFastestAsync, timeFastestComputing } from "../../../test-support/time-budget.ts";

describe("timeBudgetMs", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is 500 ms in CI and 2000 ms locally", () => {
    vi.stubEnv("MOLAT_TIME_BUDGET_MS", "");
    vi.stubEnv("CI", "true");
    expect(timeBudgetMs()).toBe(500);
    vi.stubEnv("CI", "");
    expect(timeBudgetMs()).toBe(2000);
  });

  it("takes a positive whole number from MOLAT_TIME_BUDGET_MS", () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("MOLAT_TIME_BUDGET_MS", "750");
    expect(timeBudgetMs()).toBe(750);
  });

  it.each(["0", "-5", "1.5", "soon"])("ignores %j", (value) => {
    vi.stubEnv("CI", "");
    vi.stubEnv("MOLAT_TIME_BUDGET_MS", value);
    expect(timeBudgetMs()).toBe(2000);
  });
});

describe("timeFastest", () => {
  it("runs three times by default and returns the last result with the fastest time", () => {
    const delays = [100, 1, 80];
    let calls = 0;
    const cpuMs = () => (process.cpuUsage().user + process.cpuUsage().system) / 1000;
    const { ms, value } = timeFastest(() => {
      // Busy for this long by both clocks, as the time returned is the lower one.
      const until = performance.now() + delays[calls]!;
      const cpuUntil = cpuMs() + delays[calls]!;
      while (performance.now() < until || cpuMs() < cpuUntil) continue;
      return calls++;
    });
    expect(calls).toBe(3);
    expect(value).toBe(2);
    expect(ms).toBeGreaterThanOrEqual(1);
    expect(ms).toBeLessThan(60);
  });

  it("leaves out time the work spent off the CPU, as when other processes have it", () => {
    const { ms } = timeFastest(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100));
    expect(ms).toBeLessThan(50);
  });

  it("takes the number of runs", () => {
    let calls = 0;
    timeFastest(() => calls++, 5);
    expect(calls).toBe(5);
  });

  it("times asynchronous work the same way", async () => {
    const delays = [100, 1, 80];
    let calls = 0;
    const { ms, value } = await timeFastestAsync(async () => {
      await new Promise((resolve) => setTimeout(resolve, delays[calls]));
      return calls++;
    });
    expect(calls).toBe(3);
    expect(value).toBe(2);
    expect(ms).toBeLessThan(60);
  });

  it("counts the time asynchronous work waits, unless it is said to only compute", async () => {
    const wait = () => new Promise((resolve) => setTimeout(resolve, 100));
    expect((await timeFastestAsync(wait)).ms).toBeGreaterThan(90);
    expect((await timeFastestComputing(wait)).ms).toBeLessThan(50);
  });

  it("counts the time asynchronous work computes", async () => {
    const { ms, value } = await timeFastestComputing(async () => {
      await Promise.resolve();
      const until = process.cpuUsage().user + 60_000;
      while (process.cpuUsage().user < until) continue;
      return "done";
    });
    expect(value).toBe("done");
    expect(ms).toBeGreaterThan(50);
  });
});
