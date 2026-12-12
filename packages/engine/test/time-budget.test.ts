import { afterEach, describe, expect, it, vi } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";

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
