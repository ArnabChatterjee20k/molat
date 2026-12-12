import { defineConfig, devices } from "@playwright/test";
import type { InputModeOption } from "./e2e/fixtures.ts";

const isCI = !!process.env.CI;
const port = Number(process.env.MOLAT_E2E_PORT ?? 5199);

// Chromium has EditContext, so it runs both input paths. Firefox and WebKit run in CI only:
// the machine agents share locally can't take three browsers at once (AGENTS.md, machine limits).
const chromium = [
  { name: "chromium-editcontext", use: { ...devices["Desktop Chrome"], inputMode: "editcontext" as const } },
  { name: "chromium-contenteditable", use: { ...devices["Desktop Chrome"], inputMode: "contenteditable" as const } },
];
const otherEngines = [
  { name: "firefox", use: { ...devices["Desktop Firefox"], inputMode: "auto" as const } },
  { name: "webkit", use: { ...devices["Desktop Safari"], inputMode: "auto" as const } },
];

export default defineConfig<InputModeOption>({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: isCI,
  // A retry shows whether a failure is flaky; failOnFlakyTests still fails the run.
  retries: isCI ? 1 : 0,
  failOnFlakyTests: isCI,
  workers: isCI ? undefined : 1,
  reporter: isCI ? [["list"], ["github"]] : "list",
  use: { baseURL: `http://localhost:${port}`, trace: "retain-on-failure" },
  webServer: {
    command: `npx vite --port ${port} --strictPort`,
    url: `http://localhost:${port}`,
    // Never test against some other process that happens to hold the port.
    reuseExistingServer: false,
  },
  projects: isCI ? [...chromium, ...otherEngines] : chromium,
});
