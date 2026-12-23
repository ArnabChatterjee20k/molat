// Toggles in the demo, in a real browser: written with the keyboard only, opened and closed by each person for themselves.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

type Outline = string | Outline[];

/** The blocks after the welcome text: text, or what a toggle holds. */
const written = (page: Page, pane: "a" | "b" = "b"): Promise<Outline[]> =>
  page.evaluate((pane) => {
    const outline = (block: Block): Outline => (block.children ? block.children.map(outline) : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));
    const blocks = window.molatDemo[pane].doc.blocks;
    const at = (id: string) => blocks.findIndex((block) => block.id === id);
    return blocks.slice(at("start") + 1, at("note")).map(outline);
  }, pane);

const putCaret = (page: Page, blockId: string, offset: number) =>
  page.evaluate(({ blockId, offset }) => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const at = { blockId, offset };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: at, head: at } });
  }, { blockId, offset });

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

test("written with the keyboard: slash menu, title, body, closed and open again, and out", async ({ page }) => {
  await putCaret(page, "start", 20);
  await page.keyboard.press("Enter");
  await page.keyboard.type("/toggle");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Question");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Answer");
  await expect.poll(() => written(page)).toEqual([["Question", "Answer"]]);

  // Closed from inside, the caret goes on in the title.
  const answer = page.locator("#pane-a").getByText("Answer");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(answer).toBeHidden();
  await page.keyboard.type("?");
  await expect.poll(() => written(page)).toEqual([["Question?", "Answer"]]);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(answer).toBeVisible();

  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("after");
  await expect.poll(() => written(page)).toEqual([["Question?", "Answer"], "after"]);

  // Backspace at the start of the title takes the toggle away and keeps the text; undo brings it back.
  for (let i = 0; i < 2; i++) await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Home");
  await page.keyboard.press("Backspace");
  await expect.poll(() => written(page)).toEqual(["Question?", "Answer", "after"]);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => written(page)).toEqual([["Question?", "Answer"], "after"]);
});

test("the arrow keys pass a closed toggle, and one person opening it leaves the other's closed", async ({ page }) => {
  const [mine, theirs] = ["#pane-a", "#pane-b"].map((pane) => page.locator(`${pane} [data-block-id=more-text]`)) as [ReturnType<Page["locator"]>, ReturnType<Page["locator"]>];
  await expect(mine).toBeHidden();
  await putCaret(page, "more-title", 0);
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type("X");
  await expect.poll(() => page.locator("#pane-b [data-block-id=end]").textContent()).toBe("X");
  await expect(mine).toBeHidden();

  await page.locator("#pane-a [data-block-id=more] > button").click();
  await expect(mine).toBeVisible();
  await expect(theirs).toBeHidden();
  // The button left the caret where it was.
  await page.keyboard.type("Y");
  await expect.poll(() => page.locator("#pane-b [data-block-id=end]").textContent()).toBe("XY");
});

test("copying over a closed toggle takes what it hides along", async ({ page }) => {
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: { blockId: "start", offset: 0 }, head: { blockId: "end", offset: 0 } } });
  });
  const copied = await page.evaluate(() => {
    const data = new DataTransfer();
    document.querySelector("#pane-a .molat-view, #pane-a.molat-view")!.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
    return { text: data.getData("text/plain"), html: data.getData("text/html") };
  });
  expect(copied.text).toContain("Each person opens and closes it");
  expect(copied.html).toContain("Each person opens and closes it");
});
