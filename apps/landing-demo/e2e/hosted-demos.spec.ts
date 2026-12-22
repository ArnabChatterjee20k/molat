import type { Page } from "@playwright/test";
import { expect, openDemo, surfaceOf, test } from "./fixtures.ts";

/** Collects the site's own files that didn't load, which is what a path that only works from the root causes. */
function missingFiles(page: Page): string[] {
  const missing: string[] = [];
  page.on("response", (response) => void (new URL(response.url()).hostname === "localhost" && response.status() >= 400 && missing.push(response.url())));
  page.on("pageerror", (error) => missing.push(String(error)));
  return missing;
}

test("the landing page's demo runs from a subfolder", async ({ page, inputMode }) => {
  const missing = missingFiles(page);
  await openDemo(page, inputMode);
  const title = surfaceOf(page).locator('[data-block-id="h1"]');
  await title.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" typed");
  await expect(title).toHaveText("Q3 launch plan typed");
  expect(missing).toEqual([]);
});

test("Molat Writer runs from a subfolder, reached from the landing page", async ({ page }) => {
  const missing = missingFiles(page);
  await page.goto("");
  await page.getByRole("link", { name: "Try Molat Writer" }).first().click();
  const notes = page.locator('[data-block-id="notes"]');
  await notes.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" typed");
  await expect(notes).toHaveText("My notes: typed");
  expect(missing).toEqual([]);
});

test("the playground runs from a subfolder, reached from the landing page, and links back to the writer", async ({ page }) => {
  const missing = missingFiles(page);
  await page.goto("");
  await page.getByRole("link", { name: "Open the playground" }).click();
  await page.locator('#pane-a [data-block-id="start"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type("typed by Ana");
  await expect(page.locator('#pane-b [data-block-id="start"]')).toContainText("typed by Ana");
  await page.evaluate(() => navigator.serviceWorker.ready);
  expect(missing).toEqual([]);
  await page.getByRole("link", { name: "Live demo: Molat Writer" }).click();
  await expect(page).toHaveTitle("Molat Writer");
});

test("the playground's other pages open from the hosted copy, and embeds says it has no molat-server", async ({ page }) => {
  const missing = missingFiles(page);
  for (const [name, ready] of [["suggestions", ".molat-editor-surface"], ["editing", "[data-block-id]"], ["offline", "[data-block-id]"], ["presentation", "#present"]] as const) {
    await page.goto("playground/");
    await page.locator("header").getByRole("link", { name, exact: true }).click();
    await expect(page.locator(ready).first()).toBeVisible();
  }
  const presenter = page.waitForEvent("popup");
  await page.getByRole("link", { name: "Open the presenter view" }).click();
  await expect(await presenter).toHaveURL(/\/molat\/playground\/presenter\.html$/);
  await page.locator("header").getByRole("link", { name: "demo" }).click();
  await expect(page).toHaveURL(/\/molat\/playground\/$/);
  expect(missing).toEqual([]);
  await page.goto("playground/embeds.html");
  await expect(page.locator("#no-server")).toBeVisible();
  await expect(page.locator("molat-embed")).toHaveCount(4);
});
