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

test("Mod+Alt+Enter and Mod+Alt+Backspace resolve the suggestion at the caret, and do nothing elsewhere", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const blockCount = () => page.evaluate(() => window.molatSuggestions.controller.doc.blocks.length);
  const blocksBefore = await blockCount();

  // No suggestion at the caret: no new block, nothing deleted.
  await surface.locator('[data-block-id="last"]').click();
  await page.keyboard.press("End");
  await page.keyboard.press("ControlOrMeta+Alt+Enter");
  await page.keyboard.press("ControlOrMeta+Alt+Backspace");
  await expect(surface.locator('[data-block-id="last"]')).toHaveText("Add your own words here:");
  expect(await blockCount()).toBe(blocksBefore);

  // In "leaps": Mod+Alt+Enter keeps it and drops "jumps".
  await surface.locator('ins[data-suggestion="s-leap"]').click();
  await page.keyboard.press("ControlOrMeta+Alt+Enter");
  await expect(surface.locator('[data-block-id="fox"]')).toHaveText("The quick brown fox leaps over the lazy dog.");
  expect(await blockCount()).toBe(blocksBefore);

  // In "should": Mod+Alt+Backspace keeps the original words.
  await surface.locator('ins[data-suggestion="s-tone"]').click();
  await page.keyboard.press("ControlOrMeta+Alt+Backspace");
  await expect(surface.locator('ins[data-suggestion="s-tone"], del[data-suggestion="s-tone"]')).toHaveCount(0);
  await expect(surface.locator('[data-block-id="tone"]')).toContainText("We think that we ship this on Friday");
  expect(await blockCount()).toBe(blocksBefore);
});

test("a hovered card stays beside its suggestion when the block is drawn again", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const leap = surface.locator('ins[data-suggestion="s-leap"]');
  const card = page.locator(".molat-suggestion-card-content");
  await leap.hover();
  await expect(card).toBeVisible();
  await expect(card).toContainText("more vivid");

  // Someone else adds to the end of the same paragraph: the view draws the block again, with a new element for "leaps" in the same place.
  const before = await leap.elementHandle();
  await page.evaluate(() => {
    const editor = window.molatSuggestions.controller;
    editor.apply({ ops: [{ type: "insert_inline", blockId: "fox", offset: 49, inlines: [{ text: " Yes." }] }], actor: { kind: "user", id: "ben" }, addToHistory: false });
  });
  await expect(surface.locator('[data-block-id="fox"]')).toContainText("lazy dog. Yes.");
  expect(await before!.evaluate((element) => element.isConnected)).toBe(false);
  // Make the popover measure its anchor again.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: size.width - 40, height: size.height });

  await expect(card).toBeVisible();
  await expect
    .poll(async () => {
      const word = (await leap.boundingBox())!;
      const box = (await card.boundingBox())!;
      return Math.abs(box.y - (word.y + word.height)) < 40 && Math.abs(box.x - word.x) < 80;
    })
    .toBe(true);
});
