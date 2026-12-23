// Tables pasted from the system clipboard: tab-separated plain text, and bold set on a cell (#628).
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

test.beforeEach(async ({ page, context, inputMode }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.locator("#pane-a [data-block-id]").first().click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
});

async function paste(page: Page, parts: Record<string, string>): Promise<void> {
  await page.evaluate((parts) => navigator.clipboard.write([new ClipboardItem(Object.fromEntries(Object.entries(parts).map(([type, data]) => [type, new Blob([data], { type })])))]), parts);
  await page.keyboard.press("ControlOrMeta+v");
}

test("tab-separated text becomes a table for both people, and one undo takes it back", async ({ page }) => {
  const tables = page.locator("#pane-a table");
  const before = await tables.count();
  await paste(page, { "text/plain": "Name\tTeam\nAnn\tEditor\nBo\tWriter\n" });
  for (const pane of ["#pane-a", "#pane-b"]) {
    const table = page.locator(`${pane} table`).filter({ hasText: "Editor" });
    await expect(table.locator("tbody > tr")).toHaveCount(3);
    await expect(table.locator("td")).toHaveText(["Name", "Team", "Ann", "Editor", "Bo", "Writer"]);
  }
  await page.keyboard.press("ControlOrMeta+z");
  await expect(tables).toHaveCount(before);
  await expect(page.locator("#pane-b table")).toHaveCount(before);
});

test("bold set on a cell stays, as Google Sheets copies it", async ({ page }) => {
  await paste(page, {
    "text/html": '<table><tbody><tr><td style="font-weight:bold;">Quarter</td></tr><tr><td>First</td></tr></tbody></table>',
    "text/plain": "Quarter\nFirst",
  });
  const table = page.locator("#pane-a table").filter({ hasText: "Quarter" });
  await expect(table.locator("strong")).toHaveText(["Quarter"]);
});
