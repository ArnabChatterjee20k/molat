import { test as base, expect, type Page } from "@playwright/test";

export interface InputModeOption {
  /** Which input path the view uses: each project sets it, so Chromium runs both. */
  inputMode: "auto" | "editcontext" | "contenteditable";
}

export const test = base.extend<InputModeOption>({
  inputMode: ["auto", { option: true }],
});
export { expect };

/** Opens Molat Writer on the demo model (no key), with its title and a notes paragraph. */
export async function openWriter(page: Page, inputMode: InputModeOption["inputMode"]): Promise<void> {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatWriter);
}

/** Resolves once the agent has finished (or been cancelled) and the page is idle. */
export async function waitUntilIdle(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => window.molatWriter.isBusy()), { timeout: 30_000 }).toBe(false);
}
