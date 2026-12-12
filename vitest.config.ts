import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vitest/config";

// Many agents share one machine, so local runs use at most 2 workers. CI keeps Vitest's default.
// testTimeout stops slow async tests; a synchronous infinite loop can't be stopped by it,
// so long local commands should also run under a shell timeout.
// The Svelte adapter's tests run as their own project so the Svelte compiler plugin and its
// resolve conditions apply to them alone.
export default defineConfig({
  test: {
    pool: "forks",
    maxWorkers: process.env.CI ? undefined : 2,
    minWorkers: 1,
    testTimeout: 15_000,
    hookTimeout: 15_000,
    projects: [
      {
        extends: true,
        test: {
          name: "molat",
          include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
          exclude: ["**/node_modules/**", "packages/svelte/**"],
        },
      },
      {
        extends: true,
        plugins: [svelte()],
        // Svelte's package exports a server build by default; component tests mount in the browser build.
        resolve: { conditions: ["browser"] },
        test: { name: "svelte", include: ["packages/svelte/test/**/*.test.ts"] },
      },
    ],
  },
});
