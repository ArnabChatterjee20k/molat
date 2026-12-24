// The demo by touch on a phone, and what must stay the same with a mouse.
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const ana = (page: Page) => page.locator("#pane-a");
const pane = (page: Page, id: "a" | "b") => page.locator(`section.pane:has(#pane-${id})`);

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

/** How wide and high the part is that a press in line with the middle of `target` lands on. */
async function pressableSize(target: Locator): Promise<{ width: number; height: number }> {
  await target.evaluate((element) => element.scrollIntoView({ block: "center" }));
  return target.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const reach = (stepX: number, stepY: number) => {
      let far = 0;
      while (far < 100 && element.contains(document.elementFromPoint(middle.x + stepX * far, middle.y + stepY * far))) far += 0.5;
      return far;
    };
    return { width: reach(-1, 0) + reach(1, 0), height: reach(0, -1) + reach(0, 1) };
  });
}

/** Adds a to-do item and gives the controls the finger-size rule is about. */
async function controls(page: Page): Promise<{ bold: Locator; box: Locator; arrow: Locator }> {
  await ana(page).locator('[data-block-id="last"]').click();
  await page.keyboard.type("[] Pack");
  return { bold: pane(page, "a").getByRole("button", { name: "Bold" }).first(), box: ana(page).locator("[data-task-box]"), arrow: ana(page).locator(".molat-toggle-button") };
}

test("with a mouse the buttons, the to-do box and the toggle's arrow keep their size", async ({ page }) => {
  const { bold, box, arrow } = await controls(page);
  expect((await bold.boundingBox())!.height).toBe(28);
  expect((await pressableSize(box)).width).toBeLessThanOrEqual(17);
  expect((await arrow.boundingBox())!).toMatchObject({ width: 24, height: 24 });
});

test("a new table's columns have room before anything is typed, and a width someone sets still counts", async ({ page }) => {
  await ana(page).locator('[data-block-id="end"]').click();
  await page.evaluate(() => window.molatDemo.a.run("insertTable", { rows: 2, columns: 3, headerRow: true }));
  const widths = () => ana(page).locator("table").evaluate((table: HTMLTableElement) => [...table.rows[0]!.cells].map((cell) => cell.offsetWidth));
  await expect.poll(widths).toEqual([88, 88, 88]);
  // A column drag given up with Escape leaves them as they were.
  await ana(page).locator("table").evaluate((table) => table.scrollIntoView({ block: "center" }));
  await page.evaluate(() => new Promise((done) => setTimeout(done, 200)));
  const handle = (await pane(page, "a").locator("molat-table-menu .molat-column-handle").first().boundingBox())!;
  await page.mouse.move(handle.x + 4, handle.y + 10);
  await page.mouse.down();
  await page.mouse.move(handle.x + 40, handle.y + 10);
  await expect.poll(widths).not.toEqual([88, 88, 88]);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expect.poll(widths).toEqual([88, 88, 88]);
  await page.evaluate(() => window.molatDemo.a.run("setColumnWidth", { width: 40 }));
  await expect.poll(widths).toEqual([40, 88, 88]);
});

test("only a text being edited on screen has wider empty columns, not one that is read or printed", async ({ page }) => {
  await ana(page).locator('[data-block-id="end"]').click();
  await page.evaluate(() => window.molatDemo.a.run("insertTable", { rows: 2, columns: 3, headerRow: true }));
  const width = () => ana(page).locator("table").evaluate((table: HTMLTableElement) => table.rows[0]!.cells[0]!.offsetWidth);
  await expect.poll(width).toBe(88);
  await page.emulateMedia({ media: "print" });
  await expect.poll(width).toBeLessThan(50);
  await page.emulateMedia({ media: "screen" });
  await expect.poll(width).toBe(88);
  await page.locator("#read-only-toggle").check();
  await expect.poll(width).toBeLessThan(50);
});

/** Ben's suggestion, which Ana's copy has too. */
async function benSuggests(page: Page): Promise<Locator> {
  await page.evaluate(() => {
    const { b } = window.molatDemo;
    b.run("setSuggesting", { on: true });
    b.apply({ ops: [{ type: "insert_inline", blockId: "start", offset: 0, inlines: [{ text: "Really " }] }], actor: b.actor });
  });
  const suggested = ana(page).locator('[data-block-id="start"] ins');
  await expect(suggested).toBeVisible();
  await expect(page.locator("molat-suggestions-panel li").first()).toBeAttached();
  await suggested.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await page.evaluate(() => new Promise((done) => setTimeout(done, 200)));
  return suggested;
}

test("the pointer over a suggestion opens the card of that editor only, so Accept is by its person", async ({ page }) => {
  const suggested = await benSuggests(page);
  // Offline, so what is accepted here isn't in Ben's copy too.
  await page.getByRole("button", { name: "Go offline" }).click();
  await suggested.hover();
  const accept = page.locator("molat-suggestion-card").getByRole("button", { name: "Accept suggestion" });
  await expect(accept.first()).toBeVisible();
  await expect(accept).toHaveCount(1);
  await accept.click({ timeout: 5000 });
  await expect(suggested).toHaveCount(0);
  await expect(pane(page, "b").locator('[data-block-id="start"] ins')).toHaveCount(1);
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("the first tap on a suggestion opens its card, in a text nobody has pressed in yet", async ({ page }) => {
    await (await benSuggests(page)).tap();
    await page.evaluate(() => new Promise((done) => setTimeout(done, 400)));
    await expect(pane(page, "a").locator("molat-suggestion-card").getByRole("button", { name: "Accept suggestion" })).toBeVisible();
  });

  test("arrow keys bring a toolbar button clear of the fading end", async ({ page }) => {
    const bar = pane(page, "a").locator("molat-toolbar .molat-bar");
    await pane(page, "a").getByRole("button", { name: "Bold" }).first().focus();
    const end = await bar.evaluate((element) => element.getBoundingClientRect().right - 24);
    for (let press = 0; press < 12; press++) {
      await page.keyboard.press("ArrowRight");
      expect(await page.evaluate(() => document.activeElement!.getBoundingClientRect().right)).toBeLessThanOrEqual(end + 0.5);
    }
  });

  test("what one person suggests, the other accepts from the card and the panel", async ({ page }) => {
    await expect(page.locator("molat-suggestions-panel").first()).toBeHidden();
    await ana(page).locator('[data-block-id="start"]').tap();
    await pane(page, "a").getByRole("button", { name: "Suggest changes" }).tap();
    await page.keyboard.type("hello");
    const card = page.getByRole("button", { name: "Accept suggestion" });
    await expect(card.first()).toBeVisible();
    await expect(pane(page, "b").locator("ins")).not.toHaveCount(0);

    // Scrolled to first, as by hand: blocks are drawn at their real height only once they are near the window.
    const accept = pane(page, "b").locator("molat-suggestions-panel").getByRole("button", { name: "Accept", exact: true });
    await accept.scrollIntoViewIfNeeded();
    await expect(pane(page, "b").locator('[data-block-id="photo"] img')).toHaveJSProperty("complete", true);
    await page.evaluate(() => new Promise((done) => setTimeout(done, 200)));
    await accept.tap();
    await expect(page.locator("molat-editor ins")).toHaveCount(0);
    await expect(ana(page).locator('[data-block-id="start"]')).toHaveText("Start writing here: hello");

    await ana(page).locator('[data-block-id="start"]').tap();
    await page.keyboard.type("bye");
    await card.first().tap();
    await expect(page.locator("molat-editor ins")).toHaveCount(0);
  });

  test("a second tap on commented words keeps the comment open, and a tap elsewhere closes it", async ({ page }) => {
    const word = ana(page).locator('[data-block-id="intro"] strong');
    await word.dblclick();
    await page.keyboard.press("ControlOrMeta+Alt+M");
    await page.keyboard.type("Nice word");
    await page.keyboard.press("ControlOrMeta+Enter");
    const comment = page.locator(".molat-comment-popover-content").getByText("Nice word");
    await expect(comment).toBeHidden();
    for (let press = 1; press <= 2; press++) {
      await word.tap();
      await page.evaluate(() => new Promise((done) => setTimeout(done, 400)));
      await expect(comment).toBeVisible();
    }
    // Above the comment, which covers lines below its words.
    await ana(page).locator('[data-block-id="title"]').tap();
    await expect(comment).toBeHidden();
  });

  test("the buttons, the to-do box and the toggle's arrow are 40 px to a finger", async ({ page }) => {
    for (const control of Object.values(await controls(page))) {
      const { width, height } = await pressableSize(control);
      expect(width).toBeGreaterThanOrEqual(39.5);
      expect(height).toBeGreaterThanOrEqual(39.5);
    }
    await ana(page).locator("[data-task-box]").tap();
    await expect(ana(page).locator("[data-task-box]")).toBeChecked();
  });

  test("the toolbar is one row, and its last button can be scrolled to", async ({ page }) => {
    const bar = pane(page, "a").locator("molat-toolbar .molat-bar");
    expect((await bar.boundingBox())!.height).toBeLessThan(50);
    await pane(page, "a").getByRole("button", { name: "Find", exact: true }).tap();
    await expect(pane(page, "a").locator(".molat-find-bar")).toBeVisible();
  });

  for (const [name, message] of [["Undo", /^That change can't be undone/], ["Redo", /^That change can't be redone/]] as const) {
    test(`${name} in the toolbar says why it did nothing, as its key does`, async ({ page }) => {
      const button = (label: string) => pane(page, "a").getByRole("button", { name: label, exact: true });
      const benRemovesTheLine = () => page.evaluate(() => void window.molatDemo.b.apply({ ops: [{ type: "remove_block", blockId: "start" }], actor: window.molatDemo.b.actor }));
      await ana(page).locator('[data-block-id="start"]').tap();
      // Not typing for Undo: nothing is left of typed text once its line is gone, so undo passes over it and says nothing.
      if (name === "Undo") await page.keyboard.press("Backspace");
      else {
        await page.keyboard.type("hello");
        await button("Undo").tap();
      }
      await benRemovesTheLine();
      await expect(ana(page).locator('[data-block-id="start"]')).toHaveCount(0);
      await button(name).tap();
      await expect(ana(page).locator(".molat-refused-edit-message")).toHaveText(message);
      await expect(ana(page).locator(".molat-refused-edit-message")).toBeInViewport({ ratio: 1 });
    });
  }
});
