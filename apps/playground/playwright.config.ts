import { defineConfig, devices } from "@playwright/test";
import type { InputModeOption } from "./e2e/fixtures.ts";

const isCI = !!process.env.CI;
const allEngines = process.env.MOLAT_E2E_ALL_ENGINES === "1";
const port = Number(process.env.MOLAT_E2E_PORT ?? 5199);
// The production build served by `vite preview`: the service worker is registered only there.
const previewPort = Number(process.env.MOLAT_E2E_PREVIEW_PORT ?? 5197);
const appShell = /offline-app-shell\.spec\.ts$/;

// Chromium has EditContext, so it runs both input paths. Chrome is the only supported browser for
// now (#439): Firefox and WebKit run only when MOLAT_E2E_ALL_ENGINES=1 is set.
const chromium = [
  { name: "chromium-editcontext", use: { ...devices["Desktop Chrome"], inputMode: "editcontext" as const } },
  { name: "chromium-contenteditable", use: { ...devices["Desktop Chrome"], inputMode: "contenteditable" as const } },
];
const productionBuild = [
  { name: "chromium-offline-app-shell", testMatch: appShell, use: { ...devices["Desktop Chrome"], inputMode: "auto" as const, baseURL: `http://localhost:${previewPort}` } },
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
  // By default Playwright uses half the cores, which left the suite close to the job's time limit.
  workers: isCI ? "100%" : 1,
  reporter: isCI ? [["list"], ["github"]] : "list",
  use: { baseURL: `http://localhost:${port}`, trace: "retain-on-failure" },
  webServer: [
    {
      command: `npx vite --port ${port} --strictPort`,
      url: `http://localhost:${port}`,
      // Never test against some other process that happens to hold the port.
      reuseExistingServer: false,
    },
    {
      command: `npx vite build && npx vite preview --port ${previewPort} --strictPort`,
      url: `http://localhost:${previewPort}`,
      reuseExistingServer: false,
      timeout: 180_000,
    },
  ],
  projects: [...(allEngines ? [...chromium, ...otherEngines] : chromium).map((project) => ({ ...project, testIgnore: appShell })), ...productionBuild],
});
