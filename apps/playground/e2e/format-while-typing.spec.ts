// "**bold**", "---" and web addresses typed with a real keyboard, by one person and by two.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

/** Opens the playground with these blocks as the whole document. */
async function openWith(page: Page, inputMode: string, blocks: readonly Block[]): Promise<void> {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate((json) => {
    const editor = window.molatDemo.a;
    const blocks: Block[] = JSON.parse(json);
    const removed = editor.doc.blocks.map(({ id }) => ({ type: "remove_block" as const, blockId: id }));
    editor.apply({ ops: [...removed, ...blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block }))], actor: editor.actor, addToHistory: false });
  }, JSON.stringify(blocks));
}

const line = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const surface = (page: Page, pane = "a") => page.locator(`#pane-${pane} .molat-editor-surface`);
const block = (page: Page, id: string, pane = "a") => page.locator(`#pane-${pane} [data-block-id="${id}"]`);

test("signs, a divider and an address typed in one go, seen by both, and undone one at a time", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [line("p")]);
  await block(page, "p").click();
  await page.keyboard.type("A **bold** and *italic*, `code` and ~~old~~ word, 2 * 3 * 4.");
  for (const pane of ["a", "b"]) {
    await expect(block(page, "p", pane)).toHaveText("A bold and italic, code and old word, 2 * 3 * 4.");
    await expect(block(page, "p", pane).locator("strong")).toHaveText("bold");
    await expect(block(page, "p", pane).locator("em")).toHaveText("italic");
    await expect(block(page, "p", pane).locator("code")).toHaveText("code");
    await expect(block(page, "p", pane).locator("s")).toHaveText("old");
  }
  await page.keyboard.press("Enter");
  await page.keyboard.type("---");
  await expect(surface(page, "b").locator("hr")).toHaveCount(1);
  await page.keyboard.type("See https://molat.example/docs.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Next");
  const link = surface(page, "b").locator("a");
  await expect(link).toHaveText("https://molat.example/docs");
  await expect(link).toHaveAttribute("href", "https://molat.example/docs");
  await expect(surface(page).locator("p").last()).toHaveText("Next");

  await page.keyboard.press("Enter");
  await page.keyboard.type("**x**");
  await expect(surface(page).locator("p").last().locator("strong")).toHaveText("x");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(surface(page).locator("p").last()).toHaveText("**x**");
  await page.keyboard.type("!");
  await expect(surface(page, "b").locator("p").last()).toHaveText("**x**!");
});

test("two people format in the same line at once", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [line("p", "one two")]);
  await block(page, "p").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" **ana");
  await block(page, "p", "b").click();
  await page.keyboard.press("Home");
  await page.keyboard.type("*ben* ");
  await block(page, "p").click();
  await page.keyboard.press("End");
  await page.keyboard.type("** end");
  for (const pane of ["a", "b"]) {
    await expect(block(page, "p", pane)).toHaveText("ben one two ana end");
    await expect(block(page, "p", pane).locator("em")).toHaveText("ben");
    await expect(block(page, "p", pane).locator("strong")).toHaveText("ana");
  }
});

test("ArrowDown on the last line of code that ends the document gives a line to write on", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [line("p", "Before"), { id: "code", type: "code_block", content: [{ text: "one\ntwo" }] }]);
  await block(page, "code").click();
  await page.keyboard.press("ControlOrMeta+Home");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(surface(page).locator("p")).toHaveCount(1);
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.type("after");
  await expect(surface(page).locator("p")).toHaveText(["Before", "after"]);
  await expect(block(page, "code")).toHaveText("one\ntwo");
});
