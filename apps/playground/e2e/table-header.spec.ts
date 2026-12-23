import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode, browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

const table = (page: Page) => page.locator("#pane-a table").last();
/** Each row's cells as drawn: "th" or "td". */
const drawn = (page: Page) => table(page).evaluate((element) => [...element.querySelectorAll("tr")].map((row) => [...row.children].map((cell) => cell.localName).join(" ")));

async function choose(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: "Table options" }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

test("a new table's header row looks like one, a new column matches it, and Header row and Header column turn on and off", async ({ page }) => {
  const last = page.locator("#pane-a .molat-editor-surface > [data-block-id]").last();
  await last.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await last.click();
  await page.keyboard.press("End");
  await page.locator("#pane-a").locator("..").getByRole("button", { name: "Insert table" }).click();
  await page.keyboard.press("Enter");
  await table(page).evaluate((element) => element.scrollIntoView({ block: "center" }));
  await expect.poll(() => drawn(page)).toEqual(["th th th", "td td td", "td td td"]);
  await expect(table(page).locator("th").first()).toHaveAttribute("scope", "col");
  // Seen even while empty: the header row is shaded.
  const shade = (selector: string) => table(page).locator(selector).first().evaluate((cell) => getComputedStyle(cell).backgroundColor);
  expect(await shade("th")).not.toBe(await shade("td"));

  await table(page).locator("th").last().click();
  await choose(page, "Insert column right");
  await expect.poll(() => drawn(page)).toEqual(["th th th th", "td td td td", "td td td td"]);

  // The caret stays in its cell while the cell changes.
  await table(page).locator("th").first().click();
  await page.keyboard.type("Na");
  await choose(page, "Header row");
  await expect.poll(() => drawn(page)).toEqual(["td td td td", "td td td td", "td td td td"]);
  await page.keyboard.type("me");
  await expect(table(page).locator("td").first()).toHaveText("Name");
  await choose(page, "Header column");
  await expect.poll(() => drawn(page)).toEqual(["th td td td", "th td td td", "th td td td"]);
  await page.keyboard.type("s");
  await expect(table(page).locator("th").first()).toHaveText("Names");
  await expect(table(page).locator("th").first()).toHaveAttribute("scope", "row");
});
