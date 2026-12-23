import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode, browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
  await page.goto(`/suggestions.html?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatSuggestions);
});

const surface = (page: Page) => page.locator(".molat-editor-surface");
const message = (page: Page) => page.locator(".molat-refused-edit-message");
const blockText = (page: Page, id: string) => surface(page).locator(`[data-block-id="${id}"]`).innerText();

/** Suggests moving the paragraph before the last one into the quote, turns suggesting off, and puts the caret at the start of the last one. */
async function moveIntoQuote(page: Page): Promise<void> {
  const toggle = page.getByRole("button", { name: "Suggest changes" });
  await toggle.click();
  await page.evaluate(() => {
    const editor = window.molatSuggestions.controller;
    editor.apply({ ops: [{ type: "move_block", blockId: "extra", parentId: "quote", index: 1 }], actor: editor.actor });
  });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await surface(page).locator('[data-block-id="last"]').click();
  await page.keyboard.press("Home");
}

/** Counts the element's `molat-edit-refused` events from now on. */
async function countRefused(page: Page): Promise<() => Promise<number>> {
  await page.evaluate(() => {
    const counted = window as unknown as { refusedCount: number };
    counted.refusedCount = 0;
    document.getElementById("editor")!.addEventListener("molat-edit-refused", () => counted.refusedCount++);
  });
  return () => page.evaluate(() => (window as unknown as { refusedCount: number }).refusedCount);
}

test("Backspace below \"Moved from here\" says why nothing happened, until the next edit", async ({ page }) => {
  await moveIntoQuote(page);
  const refusedCount = await countRefused(page);
  const before = await surface(page).innerText();
  const place = await surface(page).boundingBox();
  await page.keyboard.press("Backspace");
  await expect(message(page)).toHaveText("“Moved from here” only marks where text was, so other text can't join that line. Accept or reject the move first.");
  await expect(message(page)).toBeInViewport({ ratio: 1 });
  await expect(surface(page)).toBeFocused();
  expect(await surface(page).innerText()).toBe(before);
  expect(await surface(page).boundingBox()).toEqual(place);

  // Off the line the caret is in, which is the last one on the page.
  const said = (await message(page).boundingBox())!;
  const line = (await surface(page).locator('[data-block-id="last"]').boundingBox())!;
  expect(said.y + said.height <= line.y || said.y >= line.y + line.height).toBe(true);

  // A held key says it once.
  for (let i = 0; i < 5; i++) await page.keyboard.press("Backspace");
  expect(await refusedCount()).toBe(1);

  await page.keyboard.type("Hi ");
  await expect(message(page)).toHaveCount(0);
  expect(await blockText(page, "last")).toBe("Hi Add your own words here:");
});

test("the message goes when the caret moves, on Escape and when focus leaves", async ({ page }) => {
  await moveIntoQuote(page);
  await page.keyboard.press("Backspace");
  await expect(message(page)).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(message(page)).toHaveCount(0);
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Backspace");
  await expect(message(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(message(page)).toHaveCount(0);
  await expect(surface(page)).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(message(page)).toBeVisible();
  await surface(page).evaluate((element) => element.blur());
  await expect(message(page)).toHaveCount(0);
});

test("typing into a line suggested for removal is refused with a reason, and the text stays as the document has it", async ({ page }) => {
  await page.getByRole("button", { name: "Suggest changes" }).click();
  await surface(page).locator('[data-block-id="old-1-text"]').click();
  await page.keyboard.press("End");
  const refusedCount = await countRefused(page);
  await page.keyboard.type("xyz");
  await expect(message(page)).toHaveText("This is suggested for removal, so nothing can be added to it. Reject that suggestion first.");
  expect(await refusedCount()).toBe(1);
  expect(await blockText(page, "old-1-text")).toBe("An item nobody needs");

  // The next text typed elsewhere goes where the caret is.
  await surface(page).locator('[data-block-id="last"]').click();
  await expect(message(page)).toHaveCount(0);
  await page.keyboard.press("End");
  await page.keyboard.type(" yes");
  expect(await blockText(page, "last")).toBe("Add your own words here: yes");
});

test("the message keeps clear of the suggestion's card and the caret's line near the bottom of the window", async ({ page }) => {
  await page.getByRole("button", { name: "Suggest changes" }).click();
  const line = surface(page).locator('[data-block-id="old-1-text"]');
  await line.click();
  // Leaves too little room under the line for the message.
  await line.evaluate((element) => window.scrollBy(0, element.getBoundingClientRect().bottom - window.innerHeight + 30));
  const card = page.locator(".molat-suggestion-card-content");
  await expect(card).toBeVisible();
  await expect(line).toBeInViewport({ ratio: 1 });
  await page.keyboard.type("x");
  await expect(message(page)).toBeInViewport({ ratio: 1 });
  const said = (await message(page).boundingBox())!;
  for (const other of [card, line]) {
    const box = (await other.boundingBox())!;
    expect(said.y + said.height <= box.y || said.y >= box.y + box.height).toBe(true);
  }
});

test("a composition refused over a line suggested for removal says why and leaves the line as it was", async ({ page, context }) => {
  await page.getByRole("button", { name: "Suggest changes" }).click();
  await surface(page).locator('[data-block-id="old-1-text"]').click();
  await page.keyboard.press("End");
  const ime = await context.newCDPSession(page);
  await ime.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await ime.send("Input.insertText", { text: "日本" });
  await expect(message(page)).toContainText("suggested for removal");
  expect(await blockText(page, "old-1-text")).toBe("An item nobody needs");
  await surface(page).locator('[data-block-id="last"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  expect(await blockText(page, "last")).toBe("Add your own words here:!");
});

test("text pasted into a line suggested for removal says why it didn't go in", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.getByRole("button", { name: "Suggest changes" }).click();
  await page.evaluate(() => navigator.clipboard.writeText("pasted"));
  await surface(page).locator('[data-block-id="old-1-text"]').click();
  await page.keyboard.press("End");
  await page.keyboard.press("ControlOrMeta+v");
  await expect(message(page)).toContainText("suggested for removal");
  expect(await blockText(page, "old-1-text")).toBe("An item nobody needs");
});

test("keys with nothing to do stay quiet", async ({ page }) => {
  const refusedCount = await countRefused(page);
  await page.evaluate(() => {
    const editor = window.molatSuggestions.controller;
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: "top", type: "paragraph", content: [{ text: "Top" }] } }], actor: { kind: "user", id: "setup" }, addToHistory: false });
  });
  await surface(page).locator('[data-block-id="top"]').click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await surface(page).locator('[data-block-id="last"]').click();
  await page.keyboard.press("End");
  await page.keyboard.press("Delete");
  expect(await refusedCount()).toBe(0);
  await expect(message(page)).toHaveCount(0);
});
