import { expect, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode, browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
  await page.goto(`/suggestions.html?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatSuggestions);
});

test("toggle, type, then accept from the card", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const toggle = page.getByRole("button", { name: "Suggest changes" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  // The click on the toggle kept focus in the text, so the caret can be put at the end of the last paragraph.
  await surface.locator('[data-block-id="last"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" a new idea");
  await expect(surface.locator("ins", { hasText: "a new idea" })).toHaveCount(1);

  // The caret is at the end of what was typed: its card is open, and pressing Accept keeps the words.
  const card = page.locator(".molat-suggestion-card-content");
  await expect(card).toBeVisible();
  await expect(card).toContainText("you");
  await card.getByRole("button", { name: "Accept suggestion" }).click();

  await expect(surface.locator("ins", { hasText: "a new idea" })).toHaveCount(0);
  await expect(surface.locator('[data-block-id="last"]')).toHaveText("Add your own words here: a new idea");
});
