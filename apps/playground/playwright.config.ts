import { defineConfig, devices } from "@playwright/test";
import type { InputModeOption } from "./e2e/fixtures.ts";

const isCI = !!process.env.CI;
const allEngines = process.env.MOLAT_E2E_ALL_ENGINES === "1";
const port = Number(process.env.MOLAT_E2E_PORT ?? 5199);
const devPort = Number(process.env.MOLAT_E2E_DEV_PORT ?? 5197);
const appShell = /offline-app-shell\.spec\.ts$/;
const devServer = /live-demo-link\.spec\.ts$/;

// Chromium has EditContext, so it runs both input paths. Chrome is the only supported browser for
// now (#439): Firefox and WebKit run only when MOLAT_E2E_ALL_ENGINES=1 is set.
const chromium = [
  { name: "chromium-editcontext", use: { ...devices["Desktop Chrome"], inputMode: "editcontext" as const } },
  { name: "chromium-contenteditable", use: { ...devices["Desktop Chrome"], inputMode: "contenteditable" as const } },
];
const withoutInputMode = [
  // The other tests block the service worker: it would answer requests they catch, and load the whole app each time.
  { name: "chromium-offline-app-shell", testMatch: appShell, use: { ...devices["Desktop Chrome"], inputMode: "auto" as const, serviceWorkers: "allow" as const } },
  // What only `npm run dev` does.
  { name: "chromium-dev-server", testMatch: devServer, use: { ...devices["Desktop Chrome"], inputMode: "auto" as const, baseURL: `http://localhost:${devPort}` } },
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
  // Recording a trace of every test takes about a third of the run, so in CI only the retry of a failed test has one.
  use: { baseURL: `http://localhost:${port}`, serviceWorkers: "block", trace: isCI ? "on-first-retry" : "retain-on-failure", screenshot: "only-on-failure" },
  webServer: [
    {
      // The production build, as people get it. The dev server's hundreds of requests per page made every test slow.
      command: `npx vite build --mode e2e --outDir e2e/dist && npx vite preview --outDir e2e/dist --port ${port} --strictPort`,
      url: `http://localhost:${port}`,
      // Never test against some other process that happens to hold the port.
      reuseExistingServer: false,
      timeout: 180_000,
    },
    {
      command: `npx vite --port ${devPort} --strictPort`,
      url: `http://localhost:${devPort}`,
      reuseExistingServer: false,
    },
  ],
  projects: [...(allEngines ? [...chromium, ...otherEngines] : chromium).map((project) => ({ ...project, testIgnore: [appShell, devServer] })), ...withoutInputMode],
});
