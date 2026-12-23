import { test as base, expect, type Locator, type Page } from "@playwright/test";

export interface InputModeOption {
  /** Which input path the view uses: each project sets it, so Chromium runs both. */
  inputMode: "auto" | "editcontext" | "contenteditable";
}

export const test = base.extend<InputModeOption>({
  inputMode: ["auto", { option: true }],
  // The page's fonts come from Google: the tests don't wait for another site.
  page: async ({ page }, use) => {
    await page.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
    await use(page);
  },
});
export { expect };

export const surfaceOf = (page: Page): Locator => page.locator("[data-demo] .molat-editor-surface");

/** Opens the landing page and waits until the real editor is in the demo box. */
export async function openDemo(page: Page, inputMode: InputModeOption["inputMode"]): Promise<void> {
  await page.goto(`?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatLandingDemo);
  await expect(surfaceOf(page)).toBeVisible();
  // Blocks off screen are drawn when they come into view: scroll there and let that happen before a test clicks.
  await page.locator("[data-demo]").scrollIntoViewIfNeeded();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

export async function waitUntilAgentIsDone(page: Page): Promise<void> {
  await expect(page.locator("[data-agent-status]")).toHaveText("done", { timeout: 25_000 });
}

/** The visitor's and the agent's documents, as each has it. */
export function copies(page: Page): Promise<{ visitor: string; agent: string }> {
  return page.evaluate(() => ({ visitor: JSON.stringify(window.molatLandingDemo.visitor.doc), agent: JSON.stringify(window.molatLandingDemo.agent.doc) }));
}
