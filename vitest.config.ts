import { defineConfig } from "vitest/config";

// Many agents share one machine, so local runs use at most 2 workers. CI keeps Vitest's default.
// testTimeout stops slow async tests; a synchronous infinite loop can't be stopped by it,
// so long local commands should also run under a shell timeout.
export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts", "examples/backends/*/test/**/*.test.ts"],
    pool: "forks",
    maxWorkers: process.env.CI ? undefined : 2,
    minWorkers: 1,
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
