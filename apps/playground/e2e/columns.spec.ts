// Columns in the demo, in a real browser: made, filled and taken away with the keyboard, the arrows across their edges,
// and where they stand on a wide and a narrow editor.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

type Outline = string | Outline[];

/** The blocks written below `start`, above the callout: text, or for columns what each holds. */
const written = (page: Page, pane: "a" | "b" = "b"): Promise<Outline[]> =>
  page.evaluate((pane) => {
    const outline = (block: Block): Outline => (block.children ? block.children.map(outline) : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));
    const blocks = window.molatDemo[pane].doc.blocks;
    const at = (id: string) => blocks.findIndex((block) => block.id === id);
    return blocks.slice(at("start") + 1, at("note")).map(outline);
  }, pane);

const putCaret = (page: Page, blockId: string, offset: number, headId = blockId, headOffset = offset) =>
  page.evaluate(({ anchor, head }) => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor, head } });
  }, { anchor: { blockId, offset }, head: { blockId: headId, offset: headOffset } });

const caretBlock = (page: Page) => page.evaluate(() => (window.molatDemo.a.selection?.kind === "text" ? window.molatDemo.a.selection.head.blockId : null));
const undo = (page: Page) => page.keyboard.press("ControlOrMeta+z");
const left = "side-left-text";
const right = "side-right-text";

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

test("written with the keyboard: slash menu, both columns, and out below them", async ({ page }) => {
  await putCaret(page, "start", 20);
  await page.keyboard.press("Enter");
  await page.keyboard.type("/2col");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Left");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type("Right");
  await expect.poll(() => written(page)).toEqual([[["Left"], ["Right"]]]);

  // Nothing joins across the edge between them.
  await page.keyboard.press("Home");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Delete");
  await page.keyboard.type("!");
  await expect.poll(() => written(page)).toEqual([[["Left!"], ["Right"]]]);

  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("after");
  await expect.poll(() => written(page)).toEqual([[["Left!"], ["Right"]], "after"]);
});

test("a third column from the menu by keyboard, then none, one undo step each", async ({ page }) => {
  await putCaret(page, right, 3);
  const columns = page.locator("#pane-b [data-block-id=sides] [data-type=column]");
  await page.keyboard.press("Alt+F10");
  await expect(page.getByRole("menuitemradio", { name: "2 columns" })).toHaveAttribute("aria-checked", "true");
  await page.keyboard.type("3");
  await page.keyboard.press("Enter");
  await expect(columns).toHaveCount(3);
  // The caret stayed in its text.
  await page.keyboard.type("X");
  await expect(page.locator(`#pane-b [data-block-id=${right}]`)).toContainText("TypXe");

  await page.keyboard.press("Alt+F10");
  await page.keyboard.type("remove");
  await page.keyboard.press("Enter");
  await expect(columns).toHaveCount(0);
  await expect(page.locator(`#pane-b [data-block-id=${left}]`)).toContainText("Two columns keep");
  await undo(page);
  await expect(columns).toHaveCount(3);
  await undo(page);
  await undo(page);
  await expect(columns).toHaveCount(2);
});

test("the button above them covers none of their text, and Tab leaves the editor", async ({ page }) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator(`#pane-a [data-block-id=${left}]`).click();
    const button = page.locator("section.pane:has(#pane-a)").getByRole("button", { name: "Column options" });
    await expect
      .poll(async () => {
        const [inner, text] = [await button.boundingBox(), await page.locator(`#pane-a [data-block-id=sides]`).boundingBox()];
        return inner!.y + inner!.height <= text!.y;
      })
      .toBe(true);
  }
  const before = await written(page, "a");
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.closest("#pane-a .molat-view, #pane-a.molat-view") === null)).toBe(true);
  expect(await written(page, "a")).toEqual(before);
});

test("side by side in a wide editor and stacked in a narrow one; Up and Down go where the eye does", async ({ page }) => {
  const boxes = async () => [await page.locator("#pane-a [data-block-id=side-left]").boundingBox(), await page.locator("#pane-a [data-block-id=side-right]").boundingBox()];
  const [wideLeft, wideRight] = await boxes();
  expect(wideRight!.x).toBeGreaterThanOrEqual(wideLeft!.x + wideLeft!.width);
  expect(wideRight!.y).toBe(wideLeft!.y);
  await putCaret(page, left, 0);
  await page.keyboard.press("End");
  for (let i = 0; i < 6 && (await caretBlock(page)) === left; i++) await page.keyboard.press("ArrowDown");
  expect(await caretBlock(page)).toBe("last");
  await putCaret(page, right, 0);
  await page.keyboard.press("ArrowUp");
  expect(await caretBlock(page)).toBe("end");

  await page.setViewportSize({ width: 390, height: 844 });
  const [narrowLeft, narrowRight] = await boxes();
  expect(narrowRight!.x).toBe(narrowLeft!.x);
  expect(narrowRight!.y).toBeGreaterThanOrEqual(narrowLeft!.y + narrowLeft!.height);
  await putCaret(page, left, 0);
  for (let i = 0; i < 6 && (await caretBlock(page)) === left; i++) await page.keyboard.press("ArrowDown");
  expect(await caretBlock(page)).toBe(right);
  await page.keyboard.press("ArrowUp");
  expect(await caretBlock(page)).toBe(left);
});

test("Up from the columns stops at the title of a closed toggle right above them", async ({ page }) => {
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    editor.apply({ ops: [{ type: "remove_block", blockId: "end" }], actor: editor.actor });
  });
  await putCaret(page, right, 0);
  await page.keyboard.press("ArrowUp");
  expect(await caretBlock(page)).toBe("more-title");
  await expect(page.locator("#pane-a [data-block-id=more-text]")).toBeHidden();
});

test("a selection across columns copies both and is deleted without breaking them", async ({ page }) => {
  await putCaret(page, left, 4, right, 5);
  await page.keyboard.press("ControlOrMeta+c");
  await page.keyboard.press("Backspace");
  const texts = page.locator("#pane-b [data-block-id=sides] [data-type=column]");
  await expect(texts).toHaveText(["Two ", "/columns to make some. In a narrow window they stack."]);
  await undo(page);
  await expect(texts.first()).toHaveText("Two columns keep things side by side.");

  await putCaret(page, "start", 20);
  await page.keyboard.press("Enter");
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(() => written(page)).toEqual(["columns keep things side by side.", "Type "]);

  // With text around them the columns come along. The line the selection only touches doesn't.
  for (let i = 0; i < 2; i++) await undo(page);
  await putCaret(page, "more-title", 10, "last", 0);
  await page.keyboard.press("ControlOrMeta+c");
  await putCaret(page, "start", 20);
  await page.keyboard.press("Enter");
  await page.keyboard.press("ControlOrMeta+v");
  const whole = [["Two columns keep things side by side."], ["Type /columns to make some. In a narrow window they stack."]];
  const toggle = ["toggle. Press the arrow to see what is under it.", "Each person opens and closes it for themselves. Type /toggle to make one."];
  await expect.poll(() => written(page)).toEqual([toggle, "", whole]);
});

test("one takes the columns away while the other types in one: both keep the text", async ({ page }) => {
  await page.locator("#sync-toggle").click();
  await page.evaluate(() => {
    window.molatDemo.b.run("setColumns", { count: 1, columnsId: "sides" });
  });
  await putCaret(page, right, 0);
  await page.keyboard.type("Mine: ");
  await page.locator("#sync-toggle").click();
  for (const pane of ["#pane-a", "#pane-b"]) {
    await expect(page.locator(`${pane} [data-block-id=${left}]`)).toHaveText("Two columns keep things side by side.");
    await expect(page.locator(`${pane} [data-block-id=${right}]`)).toContainText("Mine: Type /columns");
    await expect(page.locator(`${pane} [data-type=columns]`)).toHaveCount(0);
  }
});
