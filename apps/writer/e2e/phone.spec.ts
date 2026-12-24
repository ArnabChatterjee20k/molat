// The Writer on a phone: what the agent writes, its card and the toolbar are in view when they are needed.
import type { Locator, Page } from "@playwright/test";
import { expect, openWriter, test, waitUntilIdle } from "./fixtures.ts";

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

/** How far below the top of the window something starts. */
const topOf = async (part: Locator): Promise<number> => (await part.boundingBox())!.y;
const toolbar = (page: Page) => page.locator("#toolbar .molat-bar");

async function openWithDraft(page: Page, inputMode: Parameters<typeof openWriter>[1]): Promise<void> {
  await openWriter(page, inputMode);
  await page.locator("#try-it").tap();
  await waitUntilIdle(page);
}

test("the demo draft is written where the person can see it", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await page.locator("#try-it").tap();
  await expect(page.locator("#editor p").first()).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#stream-status button")).toBeInViewport({ ratio: 1 });
  await waitUntilIdle(page);
});

test("after Rewrite, the change and its card are in view", async ({ page, inputMode }) => {
  await openWithDraft(page, inputMode);
  await page.locator("#editor p").first().tap();
  await page.locator("#cmd-rewrite").tap();
  await waitUntilIdle(page);
  await expect(page.locator("#card").getByRole("button", { name: "Accept suggestion" })).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#editor ins").first()).toBeInViewport();
});

test("what Continue writes is in view", async ({ page, inputMode }) => {
  await openWithDraft(page, inputMode);
  await page.locator("#editor p").first().tap();
  await page.locator("#cmd-continue").tap();
  await waitUntilIdle(page);
  await expect(page.locator("#editor").getByText("Next, we will cover")).toBeInViewport({ ratio: 1 });
});

test("the toolbar stays in reach in a long text, with the find bar and a table's button below it", async ({ page, inputMode }) => {
  await openWithDraft(page, inputMode);
  await page.locator("#editor").getByText("My notes:").tap();
  expect(await topOf(toolbar(page))).toBe(0);
  await page.getByRole("button", { name: "Bulleted list" }).tap();
  await expect(page.locator("#editor li").last()).toHaveText("My notes:");

  const bottom = (await toolbar(page).boundingBox())!.height;
  await page.getByRole("button", { name: "Find", exact: true }).tap();
  expect(await topOf(page.locator(".molat-find-bar"))).toBeGreaterThan(bottom);
  await page.keyboard.press("Escape");

  await page.locator("#editor p").first().tap();
  await page.getByRole("button", { name: "Insert table" }).tap();
  await page.locator('.molat-table-grid [data-row="8"][data-column="3"]:visible').tap();
  const table = page.locator("#editor table");
  await expect(table).toBeVisible();
  await table.evaluate((element) => window.scrollBy({ top: element.getBoundingClientRect().top + 100, behavior: "instant" }));
  await expect.poll(() => topOf(page.getByRole("button", { name: "Table options" }))).toBeGreaterThanOrEqual(bottom);
  await page.getByRole("button", { name: "Table options" }).tap();
  await expect(page.getByRole("menuitem", { name: "Insert row below" })).toBeVisible();
});

for (const [leaving, leave] of [
  ["typing in the brief", async (page: Page) => { await page.locator("#brief").tap(); await page.keyboard.type(" and testers"); }],
  ["scrolling away", async (page: Page) => page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }))],
] as const) {
  test(`someone ${leaving} while Rewrite runs isn't taken back to the text`, async ({ page, inputMode }) => {
    await openWriter(page, inputMode, "&stubDelay=60");
    await page.locator("#try-it").tap();
    await waitUntilIdle(page);
    await page.locator("#editor p").first().tap();
    await page.locator("#cmd-rewrite").tap();
    await leave(page);
    expect(await page.evaluate(() => window.molatWriter.isBusy())).toBe(true);
    const scroll = await page.evaluate(() => window.scrollY);
    await waitUntilIdle(page);
    await expect(page.locator("#status")).toContainText("Accept or reject it on the card");
    expect(await page.evaluate(() => window.scrollY)).toBe(scroll);
  });
}

test("the toolbar doesn't stay over the text on paper", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await expect(toolbar(page)).toHaveCSS("position", "sticky");
  await page.emulateMedia({ media: "print" });
  await expect(toolbar(page)).toHaveCSS("position", "static");
});
