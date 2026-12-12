import { defineConfig } from "vitest/config";

// Many agents run tests on one machine at once, so each run stays small:
// at most 2 workers, and a hung test fails instead of running forever.
export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    pool: "forks",
    maxWorkers: 2,
    minWorkers: 1,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    teardownTimeout: 10_000,
  },
});
