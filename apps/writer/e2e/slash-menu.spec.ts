import { expect, openWriter, test, waitUntilIdle } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=60");
  await page.locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
});

for (const [query, made] of [
  ["head", "h1:nth-of-type(2)"], ["bullet", "ul"], ["numbered", "ol"], ["todo", '[data-type="task_list"]'], ["quote", "blockquote"], ["code", "pre"],
  ["toggle", '[data-type="toggle"]'], ["callout", '[data-type="callout"]'], ["columns", '[data-type="column_layout"]'], ["divider", "hr"], ["contents", '[data-type="table_of_contents"]'],
] as const) {
  test(`"/${query}" and Enter make the block, and it is there after a reload`, async ({ page }) => {
    const block = page.locator(`.molat-editor-surface ${made}`);
    await expect(block).toHaveCount(0);
    await page.keyboard.type(`/${query}`);
    await expect(page.locator("molat-slash-menu").getByRole("option").first()).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(block).toHaveCount(1);
    await expect(page.locator(".molat-editor-surface")).not.toContainText(`/${query}`);
    await page.waitForTimeout(500);
    await page.reload();
    await expect(block).toHaveCount(1);
  });
}

test("a table, an equation and a picture by its address ask for what they need first", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  await page.keyboard.type("/table");
  await page.locator("molat-slash-menu").getByRole("option", { name: "Table", exact: true }).click();
  await expect(page.locator(".molat-table-grid:visible")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(surface.locator("table")).toHaveCount(1);

  await page.locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/equation");
  await page.keyboard.press("Enter");
  await page.keyboard.type("a^2");
  await page.keyboard.press("Enter");
  await expect(surface.locator('[data-type="math_block"]')).toHaveCount(1);

  await page.locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/image");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "Paste an image link" })).toBeFocused();
  await page.keyboard.type("/favicon.ico");
  await page.keyboard.press("Enter");
  await expect(surface.locator("img")).toHaveCount(1);
});

test("Escape closes the menu without stopping the agent", async ({ page }) => {
  await page.keyboard.type("Some words to go on from.");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  const options = page.locator("molat-slash-menu").getByRole("option");
  await expect(options.first()).toBeVisible();
  expect(await page.evaluate(() => window.molatWriter.isBusy())).toBe(true);
  await page.keyboard.press("Escape");
  await expect(options).toHaveCount(0);
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toContainText("Done.");
});
