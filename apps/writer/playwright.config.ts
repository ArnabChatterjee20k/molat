import { defineConfig, devices } from "@playwright/test";
import type { InputModeOption } from "./e2e/fixtures.ts";

const isCI = !!process.env.CI;
const port = Number(process.env.MOLAT_E2E_PORT ?? 5198);

// Chrome is the only supported browser for now (#439). Chromium has EditContext, so it runs both input paths.
export default defineConfig<InputModeOption>({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: isCI,
  // A retry shows whether a failure is flaky; failOnFlakyTests still fails the run.
  retries: isCI ? 1 : 0,
  failOnFlakyTests: isCI,
  // These tests mostly wait for the scripted agent to write, so one worker per CPU is faster than the default half.
  workers: isCI ? "100%" : 1,
  reporter: isCI ? [["list"], ["github"]] : "list",
  use: { baseURL: `http://localhost:${port}`, trace: "retain-on-failure" },
  webServer: {
    command: `npx vite --port ${port} --strictPort`,
    url: `http://localhost:${port}`,
    // Never test against some other process that happens to hold the port.
    reuseExistingServer: false,
  },
  projects: [
    { name: "chromium-editcontext", use: { ...devices["Desktop Chrome"], inputMode: "editcontext" as const } },
    { name: "chromium-contenteditable", use: { ...devices["Desktop Chrome"], inputMode: "contenteditable" as const } },
  ],
});
