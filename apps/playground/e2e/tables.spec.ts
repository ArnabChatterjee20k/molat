// The keyboard spec for tables (docs/accessibility.md, Tables), checked in a real browser.
import type { Page } from "@playwright/test";
import { expect, modelSelection, select, test } from "./fixtures.ts";

async function openTable(page: Page, inputMode: string): Promise<void> {
  await page.goto(`/editing.html?input=${inputMode}&doc=table`);
  await page.waitForFunction(() => !!window.molat);
}

/** The text block the caret (or the selection's head) is in. */
async function headBlock(page: Page): Promise<string | null> {
  const sel = await modelSelection(page);
  return sel.kind === "text" ? sel.head.blockId : null;
}

const rowCount = (page: Page) => page.locator("#editor tbody > tr").count();

test.describe("tables", () => {
  test.beforeEach(async ({ page, inputMode }) => {
    await openTable(page, inputMode);
  });

  test("render as a table with a caption, column widths and merged cells", async ({ page }) => {
    const table = page.locator('#editor [data-block-id="t"] > table');
    await expect(table.locator(":scope > caption")).toHaveText("Quarterly");
    await expect(table.locator("colgroup > col").nth(1)).toHaveAttribute("style", /width: 160px/);
    await expect(table.locator("th")).toHaveCount(3);
    await expect(table.locator('[data-block-id="b"]')).toHaveAttribute("colspan", "2");
    // b spans two columns: it is as wide as e and f together.
    const [b, e, f] = await Promise.all(["b", "e", "f"].map((id) => table.locator(`[data-block-id="${id}"]`).boundingBox()));
    expect(Math.abs(b!.width - (f!.x + f!.width - e!.x))).toBeLessThan(2);
  });

  test("Tab and Shift+Tab move between cells and select their text; Tab in the last cell adds a row", async ({ page }) => {
    await select(page, ["ph1", 0]);
    await page.keyboard.press("Tab");
    expect(await modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "ph2", offset: 0 }, head: { blockId: "ph2", offset: 2 } });
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    expect(await headBlock(page)).toBe("pa");
    await page.keyboard.press("Shift+Tab");
    expect(await headBlock(page)).toBe("ph3");

    await select(page, ["pf", 4]);
    await page.keyboard.press("Tab");
    expect(await rowCount(page)).toBe(4);
    await page.keyboard.type("new");
    await expect(page.locator("#editor tbody > tr").nth(3).locator("td").first()).toHaveText("new");
  });

  test("Shift+Tab in the first cell goes to the caption", async ({ page }) => {
    await select(page, ["ph1", 0]);
    await page.keyboard.press("Shift+Tab");
    expect(await modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "cap", offset: 0 }, head: { blockId: "cap", offset: 9 } });
  });

  test("Mod+A in a cell selects its text, then the document; Escape selects the cell", async ({ page }) => {
    await select(page, ["pa", 2]);
    await page.keyboard.press("ControlOrMeta+a");
    expect(await modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "pa", offset: 0 }, head: { blockId: "pa", offset: 6 } });
    await page.keyboard.press("ControlOrMeta+a");
    expect(await modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "before", offset: 0 }, head: { blockId: "after", offset: 5 } });
    await select(page, ["pe", 2]);
    await page.keyboard.press("Escape");
    expect(await modelSelection(page)).toEqual({ kind: "blocks", blockIds: ["e"] });
    await expect(page.locator('#editor [data-block-id="e"]')).toHaveClass(/molat-selected/);
  });

  test("arrow keys cross cell edges", async ({ page }) => {
    await select(page, ["pa", 6]);
    await page.keyboard.press("ArrowRight");
    expect(await modelSelection(page)).toMatchObject({ head: { blockId: "pb", offset: 0 } });
    await select(page, ["pd", 0]);
    await page.keyboard.press("ArrowLeft");
    expect(await modelSelection(page)).toMatchObject({ head: { blockId: "pb", offset: 13 } });
    await select(page, ["ph1", 1]);
    await page.keyboard.press("ArrowDown");
    expect(await headBlock(page)).toBe("pa");
    await select(page, ["pd", 1]);
    await page.keyboard.press("ArrowDown");
    expect(await headBlock(page)).toBe("after");
    await select(page, ["pe", 1]);
    await page.keyboard.press("ArrowUp");
    expect(await headBlock(page)).toBe("pb");
    // In a cell of two lines, Down from the first line stays in the cell.
    await select(page, ["pa", 3]);
    await page.keyboard.press("Shift+Enter");
    await select(page, ["pa", 1]);
    await page.keyboard.press("ArrowDown");
    expect(await headBlock(page)).toBe("pa");
    await page.keyboard.press("ArrowDown");
    expect(await headBlock(page)).toBe("pd");
  });

  test("dragging across cells selects the cells, and Delete empties them", async ({ page }) => {
    const from = await page.locator('[data-block-id="pa"]').boundingBox();
    const to = await page.locator('[data-block-id="pe"]').boundingBox();
    await page.mouse.move(from!.x + 4, from!.y + from!.height / 2);
    await page.mouse.down();
    await page.mouse.move(to!.x + 8, to!.y + to!.height / 2, { steps: 8 });
    await page.mouse.up();
    // b spans into column 2, so the rectangle grows to take f.
    await expect.poll(() => modelSelection(page)).toEqual({ kind: "blocks", blockIds: ["a", "b", "d", "e", "f"] });
    await expect(page.locator("#editor td.molat-selected")).toHaveCount(5);
    await page.keyboard.press("Delete");
    for (const id of ["a", "b", "d", "e", "f"]) await expect(page.locator(`[data-block-id="${id}"]`)).toHaveText("");
    await expect(page.locator('[data-block-id="h1"]')).toHaveText("Name");
  });

  test("Shift+arrows select cells: across a cell edge, then a cell at a time", async ({ page }) => {
    await select(page, ["pd", 5]);
    await page.keyboard.press("Shift+ArrowRight");
    await expect.poll(() => modelSelection(page)).toEqual({ kind: "blocks", blockIds: ["d", "e"] });
    await page.keyboard.press("Shift+ArrowRight");
    expect(await modelSelection(page)).toEqual({ kind: "blocks", blockIds: ["d", "e", "f"] });
    await page.keyboard.press("Shift+ArrowUp");
    expect(await modelSelection(page)).toEqual({ kind: "blocks", blockIds: ["a", "b", "d", "e", "f"] });
    await page.keyboard.press("ArrowRight");
    expect(await modelSelection(page)).toMatchObject({ kind: "text", head: { blockId: "pb", offset: 13 } });
  });
});

test.describe("the empty slot left where a new row and a new column met", () => {
  test.beforeEach(async ({ page, inputMode }) => {
    await openTable(page, inputMode);
    // The last row without its cells for the second and third column.
    await page.evaluate(() => {
      const editor = window.molat.controller;
      editor.apply({ ops: ["e", "f"].map((blockId) => ({ type: "remove_block" as const, blockId })), actor: { kind: "user", id: "peer" }, addToHistory: false });
    });
  });
  const lastRow = (page: Page) => page.locator("#editor tbody > tr").last().locator("td");

  test("a click makes the cell under the pointer, and typing goes in it", async ({ page }) => {
    const slot = page.locator("#editor [data-molat-gap]");
    const box = (await slot.boundingBox())!;
    // Both empty slots are drawn as one; the header above shows where the third column is.
    const third = (await page.locator('#editor [data-block-id="h3"]').boundingBox())!;
    await page.mouse.click(third.x + third.width / 2, box.y + box.height / 2);
    await page.keyboard.type("third");
    await expect(lastRow(page)).toHaveText(["Dates", "", "third"]);
    await expect(slot).toHaveCount(1);
    await slot.click();
    await page.keyboard.type("second");
    await expect(lastRow(page)).toHaveText(["Dates", "second", "third"]);
  });

  test("Tab goes to it, and typing goes in it", async ({ page }) => {
    await select(page, ["pd", 0]);
    await page.keyboard.press("Tab");
    await page.keyboard.type("second");
    await page.keyboard.press("Tab");
    await page.keyboard.type("third");
    await expect(lastRow(page)).toHaveText(["Dates", "second", "third"]);
  });
});
