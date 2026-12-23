import type { Page } from "@playwright/test";
import { expect, openWriter, test, waitUntilIdle } from "./fixtures.ts";

test.beforeEach(async ({ browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
});

const surface = (page: Page) => page.locator(".molat-editor-surface");

/** Reloads as a person would: the last keys, typed here with no pause between them, take some milliseconds to reach the disk. */
async function reload(page: Page): Promise<void> {
  await page.waitForTimeout(500);
  await page.reload();
  await page.waitForFunction(() => !!window.molatWriter);
}

test("a reload keeps the draft, the person's own words and the check's suggestions with their reasons", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=2");
  await expect(page.locator("#kept-state")).toHaveText("Your document is kept in this browser, on this device only.");
  await page.getByRole("button", { name: "Try it with the demo model" }).click();
  await waitUntilIdle(page);
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await waitUntilIdle(page);
  await surface(page).locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" call Ana");
  const before = await page.evaluate(() => JSON.stringify(window.molatWriter.controller.doc));

  await reload(page);
  await expect(surface(page).locator('[data-block-id="notes"]')).toHaveText("My notes: call Ana");
  expect(await page.evaluate(() => JSON.stringify(window.molatWriter.controller.doc))).toBe(before);
  await expect(page.locator("#kinds")).toContainText("Grammar (2)");
  await surface(page).locator("ins", { hasText: /^use$/ }).hover();
  const card = page.locator(".molat-suggestion-card-content");
  await expect(card).toContainText("Clearer: The plain word is easier to read.");
  await expect(card.getByRole("button", { name: /keep/ })).toBeVisible();
});

test("Start over brings back the starting text, one undo takes it back, and a reload keeps the result", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=2");
  await page.getByRole("button", { name: "Try it with the demo model" }).click();
  await waitUntilIdle(page);
  await surface(page).locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" call Ana");
  const before = await surface(page).innerText();

  await page.getByRole("button", { name: "Start over" }).click();
  await expect(surface(page).locator("[data-block-id]")).toHaveText(["Launch post: offline sync", "My notes:"]);
  await expect(page.locator("#status")).toHaveText("Started over. Undo brings your text back.");
  await page.keyboard.press("Control+z");
  expect(await surface(page).innerText()).toBe(before);

  await page.getByRole("button", { name: "Start over" }).click();
  // The caret is after "My notes:", ready to type.
  await page.keyboard.type(" fresh");
  await reload(page);
  await expect(surface(page).locator("[data-block-id]")).toHaveText(["Launch post: offline sync", "My notes: fresh"]);
});

test("Start over stops an agent that is still writing", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await page.getByRole("button", { name: "Try it with the demo model" }).click();
  await expect(surface(page).locator("h2").first()).toBeVisible();
  await page.getByRole("button", { name: "Start over" }).click();
  await waitUntilIdle(page);
  await expect(surface(page).locator("[data-block-id]")).toHaveText(["Launch post: offline sync", "My notes:"]);
});

test("a second tab shows the same draft and follows along", async ({ page, context, inputMode }) => {
  await openWriter(page, inputMode);
  await surface(page).locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" one");
  const other = await context.newPage();
  await openWriter(other, inputMode);
  await expect(surface(other).locator('[data-block-id="notes"]')).toHaveText("My notes: one");
  await page.bringToFront();
  await page.keyboard.type(" two");
  await expect(surface(other).locator('[data-block-id="notes"]')).toHaveText("My notes: one two");
});

test("where the browser can't store the draft, the page works and says the text is not kept", async ({ page, inputMode }) => {
  await page.addInitScript(() => Object.defineProperty(window, "indexedDB", { value: undefined }));
  await openWriter(page, inputMode);
  await expect(page.locator("#kept-state")).toHaveText("Not kept: this browser can't store it. The text is lost when you reload or close the page.");
  await surface(page).locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" still works");
  await expect(surface(page).locator('[data-block-id="notes"]')).toHaveText("My notes: still works");
});
