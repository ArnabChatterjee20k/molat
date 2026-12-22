import { svelte } from "@sveltejs/vite-plugin-svelte";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

// Many agents share one machine, so local runs use at most 2 workers. CI keeps Vitest's default.
// testTimeout stops slow async tests; a synchronous infinite loop can't be stopped by it,
// so long local commands should also run under a shell timeout.
// The framework tests (the bare elements in React, Vue and Svelte) are their own project, so
// the Svelte and Vue compilers and Svelte's browser build apply to them alone.
const frameworkTests = "packages/elements/test/frameworks/**/*.test.{ts,tsx}";

// Tests that hold the time of a read or a merge against a budget. They are their own project, which
// runs after the others and one file at a time, so they don't time the other workers' load.
const timingTests = [
  "packages/backend-git/test/merge-blocks.test.ts",
  ...["chart-markdown", "custom-blocks-hostile-speed", "dense", "limits", "markdown-hostile-speed", "markdown-reader", "markdown-stream", "review-marks", "table", "url-references"].map(
    (name) => `packages/format/test/${name}.test.ts`,
  ),
];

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
          include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts", "examples/backends/*/test/**/*.test.ts", "test-support/*.test.ts"],
          exclude: ["**/node_modules/**", frameworkTests, ...timingTests],
        },
      },
      {
        extends: true,
        plugins: [svelte(), vue({ template: { compilerOptions: { isCustomElement: (tag) => tag.startsWith("molat-") } } })],
        // Svelte's package exports a server build by default; component tests mount in the browser build.
        resolve: { conditions: ["browser"] },
        test: { name: "frameworks", include: [frameworkTests] },
      },
      {
        extends: true,
        test: { name: "timing", include: timingTests, sequence: { groupOrder: 1 }, poolOptions: { forks: { singleFork: true } } },
      },
    ],
  },
});
