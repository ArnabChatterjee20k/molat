import { defineConfig, devices } from "@playwright/test";
import type { InputModeOption } from "./e2e/fixtures.ts";

export default defineConfig<InputModeOption>({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: { baseURL: "http://localhost:5199", trace: "retain-on-failure" },
  webServer: {
    command: "npx vite --port 5199 --strictPort",
    url: "http://localhost:5199",
    reuseExistingServer: !process.env.CI,
  },
  projects: [
    // Chromium has EditContext; run it on both input paths.
    { name: "chromium-editcontext", use: { ...devices["Desktop Chrome"], inputMode: "editcontext" } },
    { name: "chromium-contenteditable", use: { ...devices["Desktop Chrome"], inputMode: "contenteditable" } },
    { name: "firefox", use: { ...devices["Desktop Firefox"], inputMode: "auto" } },
    { name: "webkit", use: { ...devices["Desktop Safari"], inputMode: "auto" } },
  ],
});
