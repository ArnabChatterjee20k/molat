// A table of contents in the demo, in a real browser: put in and used with the keyboard, followed with a click, kept current for both people.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const mine = "#pane-a [data-type=table_of_contents]:not([data-block-id=contents]) .molat-contents-entry";

/** The lines a pane's table of contents under test shows, set in as they look. */
const lines = (page: Page, pane: "a" | "b") =>
  page.locator(`#pane-${pane} [data-type=table_of_contents]:not([data-block-id=contents]) li`).evaluateAll((items) => (items as HTMLElement[]).map((item) => `${"  ".repeat(Number(item.style.getPropertyValue("--molat-contents-indent")))}${item.textContent}`));
const caret = (page: Page) =>
  page.evaluate(() => {
    const { doc, selection } = window.molatDemo.a;
    const block = selection.kind === "text" ? doc.blocks.find(({ id }) => id === selection.head.blockId) : undefined;
    return block && selection.kind === "text" ? [(block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""), selection.head.offset] : selection.kind;
  });

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const end = { blockId: "start", offset: 20 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: end, head: end } });
  });
  await page.keyboard.press("Enter");
});

test("with the keyboard: put in, followed by new headings, gone through, and set to another depth", async ({ page }) => {
  await page.keyboard.type("/toc");
  await page.keyboard.press("Enter");
  await expect.poll(() => lines(page, "a")).toEqual(["Welcome to Molat"]);
  await page.keyboard.type("## Plans");
  await page.keyboard.press("Enter");
  await page.keyboard.type("### Later");
  await page.keyboard.press("Enter");
  const all = ["Welcome to Molat", "  Plans", "    Later"];
  await expect.poll(() => lines(page, "a")).toEqual(all);
  await expect.poll(() => lines(page, "b")).toEqual(all);

  // Up from the heading selects the list; its options are in the block menu.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => caret(page)).toBe("blocks");
  await page.keyboard.press("Alt+F10");
  await expect(page.getByRole("menuitemradio", { name: "Headings 1 to 3" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.type("headings 1 and");
  await page.keyboard.press("Enter");
  await expect.poll(() => lines(page, "b")).toEqual(all.slice(0, 2));

  // Tab goes to the first line, arrows on, Enter to its heading.
  await page.keyboard.press("Tab");
  await expect(page.locator(mine).first()).toBeFocused();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect.poll(() => caret(page)).toEqual(["Plans", 0]);
  await page.keyboard.type("Big ");
  await expect.poll(() => lines(page, "b")).toEqual(["Welcome to Molat", "  Big Plans"]);
});

test("a click goes to the heading and typing goes on there; undo takes the list out in one step", async ({ page }) => {
  await page.keyboard.type("/toc");
  await page.keyboard.press("Enter");
  await expect.poll(() => lines(page, "a")).toEqual(["Welcome to Molat"]);
  await page.keyboard.type("After it");
  await page.locator(mine).first().click();
  await expect.poll(() => caret(page)).toEqual(["Welcome to Molat", 0]);
  await expect(page.locator("#pane-a [data-block-id=title]")).toBeInViewport();
  await page.keyboard.type("A ");
  await expect.poll(() => lines(page, "b")).toEqual(["A Welcome to Molat"]);
  const has = () => page.evaluate(() => window.molatDemo.b.doc.blocks.some((block) => block.type === "table_of_contents" && block.id !== "contents"));
  for (let i = 0; i < 3 && (await has()); i++) await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(has).toBe(false);
  await expect.poll(() => page.evaluate(() => window.molatDemo.b.doc.blocks[0]!.content)).toEqual([{ text: "Welcome to Molat" }]);
});

test("copied and pasted, it stays one", async ({ page }) => {
  await page.keyboard.type("/toc");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => caret(page)).toBe("blocks");
  await page.keyboard.press("ControlOrMeta+c");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(() => page.evaluate(() => window.molatDemo.b.doc.blocks.filter((block) => block.type === "table_of_contents").length)).toBe(3);
  expect(await page.evaluate(() => window.molatDemo.b.doc.blocks.filter((block) => block.type.endsWith("_list")).length)).toBe(1);
});
