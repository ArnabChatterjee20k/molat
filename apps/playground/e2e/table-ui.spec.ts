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

/** A 6 × 3 table with text above and below, and the caret in its first cell. `height`: the text box scrolls. */
async function longPageWithTable(page: import("@playwright/test").Page, height?: number): Promise<void> {
  await page.evaluate((height) => {
    const pane = document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } };
    const editor = window.molatDemo.a;
    const words = (id: string) => ({ id, type: "paragraph", content: [{ text: id }] });
    const cell = (id: string) => ({ id, type: "table_cell", children: [words(`${id}-text`)] });
    const rows = [0, 1, 2, 3, 4, 5].map((row) => ({ id: `r${row}`, type: "table_row", children: [0, 1, 2].map((column) => cell(`c${row}${column}`)) }));
    const table = { id: "t", type: "table", children: [...[0, 1, 2].map((column) => ({ id: `col${column}`, type: "table_column" })), ...rows] };
    const blocks = [...Array.from({ length: 20 }, (_, i) => words(`above-${i}`)), table, ...Array.from({ length: 40 }, (_, i) => words(`below-${i}`))];
    pane.view.focus();
    const at = { blockId: "c00-text", offset: 0 };
    const result = editor.apply({ ops: blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })), actor: editor.actor, selectionAfter: { kind: "text", anchor: at, head: at } });
    if (!result.ok) throw new Error(result.error.message);
    if (height) Object.assign(pane.style, { display: "block", height: `${height}px`, overflowY: "auto" });
  }, height);
  await page.locator('#pane-a [data-block-id="t"]').scrollIntoViewIfNeeded();
}

const scrollBlockIntoView = (page: import("@playwright/test").Page, id: string, block: ScrollLogicalPosition) =>
  page.evaluate(([id, block]) => document.querySelector(`#pane-a [data-block-id="${id}"]`)!.scrollIntoView({ block: block as ScrollLogicalPosition, behavior: "instant" }), [id, block] as const);

for (const height of [undefined, 300]) {
  test(`the table button and column handles hide while the table is scrolled out of ${height ? "a text box" : "the page"}, and come back with it`, async ({ page }) => {
    await longPageWithTable(page, height);
    const pane = page.locator("section.pane:has(#pane-a)");
    const button = pane.getByRole("button", { name: "Table options" });
    const handles = pane.locator(".molat-column-handle");
    await expect(button).toBeVisible();

    // Past its end, then back, then before its start.
    await scrollBlockIntoView(page, "below-12", "start");
    await expect(button).toBeHidden();
    await expect(handles.first()).toBeHidden();
    await scrollBlockIntoView(page, "t", "center");
    await expect(button).toBeVisible();
    await expect(handles.first()).toBeVisible();
    await scrollBlockIntoView(page, "above-0", "start");
    await scrollBlockIntoView(page, "above-3", "end");
    await expect(button).toBeHidden();

    // Only its last rows show: the button is on them, and the handles don't reach past what shows.
    await scrollBlockIntoView(page, "r4", "start");
    await expect(button).toBeVisible();
    const top = await page.evaluate((isBox) => (isBox ? document.getElementById("pane-a")!.getBoundingClientRect().top : 0), height !== undefined);
    expect((await button.boundingBox())!.y).toBeGreaterThanOrEqual(top);
    expect((await handles.first().boundingBox())!.y).toBeGreaterThanOrEqual(top - 1);

    // It still works there, and the text still has the caret.
    await button.click();
    await page.getByRole("menuitem", { name: "Insert row below" }).click();
    await expect(page.locator("#pane-a table tr")).toHaveCount(7);
  });
}

test("a table menu open from the keyboard closes when its table is scrolled away, and the text gets the focus", async ({ page }) => {
  await longPageWithTable(page);
  await expect(page.locator("section.pane:has(#pane-a)").getByRole("button", { name: "Table options" })).toBeVisible();
  await page.keyboard.press("Alt+F10");
  const menu = page.getByRole("menu", { name: "Table options" });
  await expect(menu).toBeVisible();
  await scrollBlockIntoView(page, "below-12", "start");
  await expect(menu).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Ana" })).toBeFocused();
  const scrolledTo = await page.evaluate(() => window.scrollY);
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrolledTo);
});

test("add a caption from the table menu, type in it, and remove it", async ({ page }) => {
  await longPageWithTable(page);
  const pane = page.locator("section.pane:has(#pane-a)");
  const caption = page.locator("#pane-a table > caption");
  await page.locator("#pane-a table").scrollIntoViewIfNeeded();
  await pane.getByRole("button", { name: "Table options" }).click();
  await page.getByRole("menuitem", { name: "Add caption" }).click();
  await page.keyboard.type("Sales by month");
  await expect(caption).toHaveText("Sales by month");

  await page.locator("#pane-a table td").first().click();
  await pane.getByRole("button", { name: "Table options" }).click();
  await page.getByRole("menuitem", { name: "Remove caption" }).click();
  await expect(caption).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(caption).toHaveText("Sales by month");
});
