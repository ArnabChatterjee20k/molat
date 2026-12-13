import { defineConfig, devices } from "@playwright/test";

// The keystroke benchmark (bench/keystroke.bench.ts): Chromium only, one worker, no retries (a retry would hide noise).
// Run it with `npm run bench -w @molat/playground`. It is not part of `npm run e2e`.
const port = Number(process.env.MOLAT_BENCH_PORT ?? 5198);

export default defineConfig({
  testDir: "bench",
  testMatch: "*.bench.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: 300_000,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: { baseURL: `http://localhost:${port}`, ...devices["Desktop Chrome"] },
  webServer: {
    command: `npx vite --port ${port} --strictPort`,
    url: `http://localhost:${port}`,
    reuseExistingServer: false,
  },
});
