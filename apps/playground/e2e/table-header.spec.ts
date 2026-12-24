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

test("a word copied from a header cell pastes with the marks it has in the document, and no others", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const start = page.locator('#pane-a [data-block-id="start"]');
  await start.click();
  await page.keyboard.press("End");
  await page.locator("#pane-a").locator("..").getByRole("button", { name: "Insert table" }).click();
  await page.keyboard.press("Enter");
  await expect.poll(() => drawn(page)).toEqual(["th th th", "td td td", "td td td"]);
  await table(page).evaluate((element) => element.scrollIntoView({ block: "center" }));
  await table(page).locator("th").first().click();
  await choose(page, "Header column");
  await expect.poll(() => drawn(page)).toEqual(["th th th", "th td td", "th td td"]);
  await table(page).locator("th").nth(1).click();
  await page.keyboard.type("Top");
  await table(page).locator("th").nth(3).click();
  await page.keyboard.type("Side");
  await table(page).locator("th").nth(4).click();
  await page.keyboard.press("ControlOrMeta+b");
  await page.keyboard.type("Heavy");

  const pasted = (): Promise<unknown> => page.evaluate(() => window.molatDemo.a.doc.blocks.find((block) => block.id === "start")!.content!.filter((inline) => "text" in inline && /Top|Side|Heavy/.test(inline.text)));
  for (const [word, bold] of [["Top", false], ["Side", false], ["Heavy", true]] as const) {
    // On the word: the middle of its paragraph is beside it.
    await table(page).getByText(word, { exact: true }).dblclick({ position: { x: 10, y: 10 } });
    await page.keyboard.press("ControlOrMeta+c");
    await start.click();
    await page.evaluate(() => {
      const editor = window.molatDemo.a;
      const length = editor.doc.blocks.find((block) => block.id === "start")!.content!.reduce((sum, inline) => sum + ("text" in inline ? inline.text.length : 1), 0);
      editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: { blockId: "start", offset: 0 }, head: { blockId: "start", offset: length } } });
    });
    await page.keyboard.press("ControlOrMeta+v");
    await expect.poll(pasted).toEqual([{ text: word, ...(bold ? { marks: [{ type: "bold" }] } : {}) }]);
  }
});
