// Dragging text within the editor and into it, and keys that delete a word at a block's edge.
import type { Page } from "@playwright/test";
import { docText, domBlocks, expect, modelSelection, openPlain, select, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode }) => {
  await openPlain(page, inputMode);
});

/** The middle of the character at `offset` of a block, or its left edge. */
function placeOf(page: Page, blockId: string, offset: number, at: "middle" | "left" = "middle"): Promise<{ x: number; y: number }> {
  return page.evaluate(
    ([blockId, offset, at]) => {
      const text = document.createTreeWalker(document.querySelector(`#editor [data-block-id="${blockId}"]`)!, NodeFilter.SHOW_TEXT).nextNode()!;
      const range = document.createRange();
      range.setStart(text, offset);
      range.setEnd(text, offset + 1);
      const box = range.getBoundingClientRect();
      return { x: at === "left" ? box.left + 1 : box.left + box.width / 2, y: box.top + box.height / 2 };
    },
    [blockId, offset, at] as const,
  );
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, key?: string): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 8, from.y + 4, { steps: 4 });
  if (key) await page.keyboard.down(key);
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
  if (key) await page.keyboard.up(key);
}

test("text dragged to another block moves there in one undo step, selected, and typing goes on there", async ({ page }) => {
  await select(page, ["p1", 0], ["p1", 2]);
  await page.keyboard.press("ControlOrMeta+b");
  await drag(page, await placeOf(page, "p1", 0), await placeOf(page, "p2", 1, "left"));
  await expect.poll(() => docText(page)).toBe("e\ntonwo");
  expect(await domBlocks(page)).toEqual(["e", "tonwo"]);
  expect(await page.evaluate(() => window.molat.controller.doc.blocks[1]!.content)).toEqual([{ text: "t" }, { text: "on", marks: [{ type: "bold" }] }, { text: "wo" }]);
  expect(await modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "p2", offset: 1 }, head: { blockId: "p2", offset: 3 } });
  await page.keyboard.press("ControlOrMeta+z");
  expect(await docText(page)).toBe("one\ntwo");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await page.keyboard.type("X");
  expect(await docText(page)).toBe("e\ntXwo");
  expect(await domBlocks(page)).toEqual(["e", "tXwo"]);
});

test("text dragged with the copy key held is copied", async ({ page }) => {
  await select(page, ["p1", 0], ["p1", 2]);
  await drag(page, await placeOf(page, "p1", 0), await placeOf(page, "p2", 1, "left"), process.platform === "darwin" ? "Alt" : "Control");
  await expect.poll(() => docText(page)).toBe("one\ntonwo");
});

test("a selection across blocks moves with its line break", async ({ page }) => {
  await select(page, ["p2", 3]);
  await page.keyboard.press("Enter");
  await page.keyboard.type("three");
  await select(page, ["p1", 1], ["p2", 2]);
  const last = await page.evaluate(() => window.molat.controller.doc.blocks[2]!.id);
  await drag(page, await placeOf(page, "p1", 1), await placeOf(page, last, 2, "left"));
  await expect.poll(() => docText(page)).toBe("oo\nthne\ntwree");
  expect(await domBlocks(page)).toEqual(["oo", "thne", "twree"]);
});

test("text someone else moved along during the drag is still the text that moves", async ({ page }) => {
  await select(page, ["p1", 0], ["p1", 2]);
  const from = await placeOf(page, "p1", 0);
  const to = await placeOf(page, "p2", 1, "left");
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 8, from.y + 4, { steps: 4 });
  await page.evaluate(() => window.molat.controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "their " }] }], actor: { kind: "user", id: "ben" } }));
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => docText(page)).toBe("their e\ntonwo");
});

test("text dragged in from the page around the editor goes where it is dropped", async ({ page }) => {
  await page.evaluate(() => {
    const outside = document.createElement("p");
    outside.id = "outside";
    outside.innerHTML = "<b>outside</b>";
    outside.style.cssText = "position: fixed; top: 0; right: 0; margin: 0; background: Canvas";
    document.body.append(outside);
    getSelection()!.selectAllChildren(outside);
  });
  const box = (await page.locator("#outside").boundingBox())!;
  await drag(page, { x: box.x + box.width / 2, y: box.y + box.height / 2 }, await placeOf(page, "p2", 1, "left"));
  await expect.poll(() => docText(page)).toBe("one\ntoutsidewo");
  await page.keyboard.press("ControlOrMeta+z");
  expect(await docText(page)).toBe("one\ntwo");
});

test("deleting a word at a block's edge joins the blocks", async ({ page }) => {
  const word = process.platform === "darwin" ? "Alt" : "Control";
  await select(page, ["p2", 0]);
  await page.keyboard.press(`${word}+Backspace`);
  expect(await docText(page)).toBe("onetwo");
  await page.keyboard.press("ControlOrMeta+z");
  await select(page, ["p1", 3]);
  await page.keyboard.press(`${word}+Delete`);
  expect(await docText(page)).toBe("onetwo");
  expect(await domBlocks(page)).toEqual(["onetwo"]);
  // Within a block it still takes one word.
  await page.keyboard.type(" ");
  await page.keyboard.press(`${word}+Backspace`);
  expect(await docText(page)).toBe("two");
});

test("undo after a Markdown shortcut brings back what was typed", async ({ page }) => {
  await select(page, ["p2", 3]);
  await page.keyboard.press("Enter");
  await page.keyboard.type("1. ");
  expect(await page.evaluate(() => window.molat.controller.doc.blocks[2]!.type)).toBe("ordered_list");
  await page.keyboard.press("ControlOrMeta+z");
  expect(await domBlocks(page)).toEqual(["one", "two", "1. "]);
  await page.keyboard.type("not a list");
  expect(await domBlocks(page)).toEqual(["one", "two", "1. not a list"]);
});
