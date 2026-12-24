// Where the table's button and column handles go when the editor fills the window from inside a small
// clipped box, and when the text box scrolls sideways.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const table = (page: Page) => page.locator('#pane-a [data-block-id="t"]');
const tools = (page: Page) => page.locator("section.pane:has(#pane-a)");
const button = (page: Page) => tools(page).getByRole("button", { name: "Table options" });
const handles = (page: Page) => tools(page).locator(".molat-column-handle");

const boxOf = async (locator: ReturnType<Page["locator"]>) => {
  const box = (await locator.boundingBox())!;
  return { left: box.x, top: box.y, right: box.x + box.width, bottom: box.y + box.height };
};

/** Puts a 2 × 4 table first in the document, with the caret in its first cell. `columnWidth`: every column's width. */
async function showTable(page: Page, columnWidth?: number): Promise<void> {
  await page.evaluate((width) => {
    const editor = window.molatDemo.a;
    const columns = [0, 1, 2, 3];
    const words = (id: string) => ({ id, type: "paragraph", content: [{ text: id }] });
    const rows = [0, 1].map((row) => ({ id: `r${row}`, type: "table_row", children: columns.map((column) => ({ id: `c${row}${column}`, type: "table_cell", children: [words(`c${row}${column}-text`)] })) }));
    const block = { id: "t", type: "table", children: [...columns.map((column) => ({ id: `col${column}`, type: "table_column", ...(width ? { attrs: { width } } : {}) })), ...rows] };
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const at = { blockId: "c00-text", offset: 0 };
    const result = editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: words("first") }, { type: "insert_block", parentId: null, index: 1, block }], actor: editor.actor, selectionAfter: { kind: "text", anchor: at, head: at } });
    if (!result.ok) throw new Error(result.error.message);
  }, columnWidth);
}

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

for (const [name, box] of [
  ["a small clipped box", { overflow: "hidden", height: "120px" }],
  ["a clipped box with display: contents", { overflow: "hidden", display: "contents" }],
] as const) {
  test(`an editor that fills the window from inside ${name} has its table tools at the table`, async ({ page }) => {
    await page.evaluate((box) => {
      const pane = document.querySelector<HTMLElement>("section.pane:has(#pane-a)")!;
      const around = document.createElement("div");
      pane.before(around);
      around.append(pane);
      Object.assign(around.style, box);
      Object.assign(pane.style, { position: "fixed", inset: "0", zIndex: "5", overflow: "auto" });
    }, box);
    await showTable(page);
    await expect(button(page)).toBeVisible();
    const at = await boxOf(table(page));
    const press = await boxOf(button(page));
    expect(Math.abs(press.bottom - at.top)).toBeLessThanOrEqual(4);
    await expect(handles(page)).toHaveCount(4);
    const handle = await boxOf(handles(page).first());
    expect(handle.top).toBeCloseTo(at.top, 0);
    expect(handle.bottom).toBeCloseTo(at.bottom, 0);
  });
}

test("in a text box that scrolls sideways, the table button and the column handles stay inside it", async ({ page }) => {
  await showTable(page, 200);
  await page.evaluate(() => {
    const pane = document.getElementById("pane-a")!;
    Object.assign(pane.style, { display: "block", width: "420px", height: "400px", overflow: "auto" });
    // The table takes its full width, so the text box is what scrolls.
    document.querySelector<HTMLElement>('#pane-a [data-block-id="t"]')!.style.width = "800px";
  });
  const edges = () => page.evaluate(() => {
    const pane = document.getElementById("pane-a")!.getBoundingClientRect();
    return { left: pane.left, right: pane.right };
  });
  const expectInside = async (count: number) => {
    const pane = await edges();
    await expect(handles(page)).toHaveCount(count);
    // A handle is centred on its column's edge.
    for (const handle of await handles(page).all()) {
      const { left, right } = await boxOf(handle);
      expect((left + right) / 2).toBeGreaterThanOrEqual(pane.left - 1);
      expect((left + right) / 2).toBeLessThanOrEqual(pane.right + 1);
    }
    const press = await boxOf(button(page));
    expect(press.left).toBeGreaterThanOrEqual(pane.left - 1);
    expect(press.right).toBeLessThanOrEqual(pane.right + 1);
  };
  const scrollTo = (left: number) => page.evaluate((left) => { document.getElementById("pane-a")!.scrollLeft = left; }, left);
  await scrollTo(1);
  await expect(button(page)).toBeVisible();
  await expectInside(2);
  await scrollTo(250);
  await expectInside(2);

  // What shows still works: the menu opens at the button.
  await button(page).click();
  await page.getByRole("menuitem", { name: "Insert row below" }).click();
  await expect(page.locator("#pane-a table tr")).toHaveCount(3);
});
