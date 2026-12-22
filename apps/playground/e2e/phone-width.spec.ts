import { expect, test } from "@playwright/test";

// Every page of the hosted playground (see `pages` in vite.config.ts).
const pages = { "": "#pane-b [data-block-id]", "editing.html": "[data-block-id]", "suggestions.html": "[data-block-id]", "embeds.html": "molat-embed", "present.html": "#present", "presenter.html": "molat-presenter", "offline.html": "[data-block-id]" };

test.use({ viewport: { width: 375, height: 812 } });

for (const [path, ready] of Object.entries(pages)) {
  test(`/${path} fits a phone's width`, async ({ page }) => {
    await page.goto(`/${path}`);
    await expect(page.locator(ready).first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
}
