// The table UI in the demo, in a real browser: insert a 3 × 3 table from the toolbar's picker,
// add a row from the table menu, merge two cells, and drag a column's edge.
import { expect, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

test("insert a 3 × 3 table, add a row, merge two cells and resize a column", async ({ page }) => {
  const pane = page.locator("section.pane:has(#pane-a)");
  const table = page.locator("#pane-a table");

  // Put the caret in the empty line at the end, then pick 3 × 3 in the toolbar's grid.
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    editor.apply({
      ops: [],
      actor: editor.actor,
      addToHistory: false,
      selectionAfter: { kind: "text", anchor: { blockId: "start", offset: 0 }, head: { blockId: "start", offset: 0 } },
    });
  });
  await pane.getByRole("button", { name: "Insert table" }).click();
  const grid = pane.locator(".molat-table-grid").first();
  await expect(grid).toBeVisible();
  await grid.locator('[data-row="3"][data-column="3"]').click();
  await expect(table.locator("tr")).toHaveCount(3);
  await expect(table.locator("tr").first().locator("th")).toHaveCount(3);
  // The picker's tables start with a header row.
  expect(await page.evaluate(() => window.molatDemo.a.doc.blocks.find((block) => block.type === "table")!.children!.find((child) => child.type === "table_row")!.attrs?.header)).toBe(true);

  // Add a row below the one the caret is in.
  await pane.getByRole("button", { name: "Table options" }).click();
  await page.getByRole("menuitem", { name: "Insert row below" }).click();
  await expect(table.locator("tr")).toHaveCount(4);

  // Select two cells of the second row and merge them.
  const second = table.locator("tr").nth(1).locator("td");
  // The mouse only reaches what is on screen.
  await second.first().scrollIntoViewIfNeeded();
  const [a, b] = [await second.nth(0).boundingBox(), await second.nth(1).boundingBox()];
  await page.mouse.move(a!.x + 4, a!.y + 4);
  await page.mouse.down();
  await page.mouse.move(b!.x + b!.width - 4, b!.y + 4, { steps: 4 });
  await page.mouse.up();
  await pane.getByRole("button", { name: "Table options" }).click();
  await page.getByRole("menuitem", { name: "Merge cells" }).click();
  await expect(table.locator("tr").nth(1).locator("td")).toHaveCount(2);
  await expect(table.locator("tr").nth(1).locator("td").first()).toHaveAttribute("colspan", "2");

  // Drag the first column's right edge 80 pixels: one undo step, and the column is that much wider.
  const before = await table.locator("tr").first().locator("th").first().boundingBox();
  const handle = pane.locator(".molat-column-handle").first();
  await handle.scrollIntoViewIfNeeded();
  const edge = (await handle.boundingBox())!;
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 10);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 80, edge.y + 10, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await table.locator("tr").first().locator("th").first().boundingBox())!.width).toBeGreaterThan(before!.width + 60);
  const width = await page.evaluate(() => {
    const table = window.molatDemo.a.doc.blocks.find((block) => block.type === "table")!;
    return table.children!.find((child) => child.type === "table_column")!.attrs?.width;
  });
  expect(typeof width).toBe("number");
});
