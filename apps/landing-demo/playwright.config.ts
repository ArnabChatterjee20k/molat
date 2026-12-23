import { defineConfig, devices } from "@playwright/test";
import type { InputModeOption } from "./e2e/fixtures.ts";

const isCI = !!process.env.CI;
const port = Number(process.env.MOLAT_E2E_PORT ?? 5196);
/** The folder the site is served from, as GitHub Pages serves it. */
const siteUrl = `http://localhost:${port}/molat/`;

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
  // Recording a trace of every test takes about a third of the run, so in CI only the retry of a failed test has one.
  use: { baseURL: siteUrl, trace: isCI ? "on-first-retry" : "retain-on-failure", screenshot: "only-on-failure" },
  webServer: {
    // The deployed site, built by the script the Pages workflow runs. e2e/dist is not committed.
    command: `rm -rf e2e/dist && ../../deploy/pages/build-site.sh e2e/dist && npx vite preview --base /molat/ --outDir e2e/dist --port ${port} --strictPort`,
    url: siteUrl,
    // Never test against some other process that happens to hold the port.
    reuseExistingServer: false,
    timeout: 180_000,
  },
  projects: [
    { name: "chromium-editcontext", use: { ...devices["Desktop Chrome"], inputMode: "editcontext" as const } },
    { name: "chromium-contenteditable", use: { ...devices["Desktop Chrome"], inputMode: "contenteditable" as const } },
  ],
});
