import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

type PaneId = "a" | "b";

const line = (page: Page, id: PaneId) => page.locator(`#pane-${id} [data-block-id="start"]`);
const emojiMenu = (page: Page) => page.locator(".molat-caret-menu-content:visible");

/** Focuses a pane and puts the caret in the last paragraph, at its end or at `offset`. */
async function placeCaret(page: Page, id: PaneId, offset?: number): Promise<void> {
  await page.evaluate(
    ([id, offset]) => {
      const editor = window.molatDemo[id];
      const content = editor.doc.blocks.find((block) => block.id === "start")!.content ?? [];
      const point = { blockId: "start", offset: offset ?? content.reduce((length, inline) => length + ("text" in inline ? inline.text.length : 1), 0) };
      (document.getElementById(`pane-${id}`) as HTMLElement & { view: { focus(): void } }).view.focus();
      editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: point, head: point } });
    },
    [id, offset] as const,
  );
}

test.beforeEach(async ({ page, inputMode: mode }) => {
  await page.goto(`/?input=${mode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

test("an emoji picked with the keyboard shows in both panes, and one undo brings the typed text back", async ({ page }) => {
  await placeCaret(page, "a");
  await page.keyboard.type(":roc");
  await expect(emojiMenu(page).getByRole("option").first()).toHaveText(/:rocket:/);
  await page.keyboard.press("Enter");
  await expect(emojiMenu(page)).toHaveCount(0);
  await expect(line(page, "a")).toHaveText("Start writing here: 🚀");
  await expect(line(page, "b")).toHaveText("Start writing here: 🚀");
  await page.keyboard.type("!");
  await expect(line(page, "b")).toHaveText("Start writing here: 🚀!");
  // One undo for what was typed after it, one for the emoji.
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(line(page, "a")).toHaveText("Start writing here: :roc");
  await expect(line(page, "b")).toHaveText("Start writing here: :roc");
});

test("a name written in full becomes its emoji, and typing goes on after it", async ({ page }) => {
  await placeCaret(page, "a");
  await page.keyboard.type("ok :tada: at 10:30 :)", { delay: 20 });
  await expect(line(page, "a")).toHaveText("Start writing here: ok 🎉 at 10:30 :)");
  await expect(line(page, "b")).toHaveText("Start writing here: ok 🎉 at 10:30 :)");
  await expect(emojiMenu(page)).toHaveCount(0);
  // Backspace takes a whole emoji, however many characters it is made of.
  await placeCaret(page, "a", "Start writing here: ok 🎉".length);
  await page.keyboard.press("Backspace");
  await expect(line(page, "a")).toHaveText("Start writing here: ok  at 10:30 :)");
});

test("Tab in a list item picks the emoji and leaves the item where it is", async ({ page }) => {
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const end = { blockId: "tip-undo-text", offset: editor.doc.blocks.find((block) => block.id === "tips")!.children!.find((item) => item.id === "tip-undo")!.children![0]!.content!.reduce((length, inline) => length + ("text" in inline ? inline.text.length : 1), 0) };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: end, head: end } });
  });
  await page.keyboard.type(" :roc");
  await expect(emojiMenu(page).getByRole("option").first()).toHaveText(/:rocket:/);
  await page.keyboard.press("Tab");
  await expect(page.locator("#pane-b [data-block-id=tip-undo-text]")).toHaveText(/ 🚀$/);
  expect(await page.evaluate(() => window.molatDemo.a.doc.blocks.find((block) => block.id === "tips")!.children!.map((item) => item.id))).toContain("tip-undo");
});

test("Emoji in the slash menu opens the same menu, and a click picks one", async ({ page }) => {
  await placeCaret(page, "a");
  await page.keyboard.type("/emoji");
  await expect(page.getByRole("option", { name: "Emoji" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(emojiMenu(page).getByRole("option", { name: ":thumbsup:" })).toBeVisible();
  await page.keyboard.type("fire");
  await emojiMenu(page).getByRole("option").first().click();
  await expect(line(page, "b")).toHaveText("Start writing here: 🔥");
  await page.keyboard.type(" hot");
  await expect(line(page, "b")).toHaveText("Start writing here: 🔥 hot");
});

test("two people edit the line at once, one of them offline and picking an emoji: both copies end up the same", async ({ page }) => {
  await page.getByRole("button", { name: "Go offline" }).click();
  await placeCaret(page, "a");
  await page.keyboard.type(":heart");
  await expect(emojiMenu(page).getByRole("option", { name: ":heart:" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(line(page, "a")).toHaveText("Start writing here: ❤️");
  await placeCaret(page, "b", 0);
  await page.keyboard.type("Ben: ");
  await placeCaret(page, "b");
  await page.keyboard.type("done");
  await page.getByRole("button", { name: "Go online" }).click();
  await expect(line(page, "a")).toHaveText(/^Ben: Start writing here: (❤️done|done❤️)$/);
  expect(await page.evaluate(() => JSON.stringify(window.molatDemo.a.doc) === JSON.stringify(window.molatDemo.b.doc))).toBe(true);
});

test("text being composed doesn't open the menu", async ({ page }) => {
  await placeCaret(page, "a");
  const cdp = await page.context().newCDPSession(page);
  for (const text of [":", ":s", ":sm", ":smi"]) await cdp.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  await expect(line(page, "a")).toHaveText("Start writing here: :smi");
  await page.waitForTimeout(300);
  await expect(emojiMenu(page)).toHaveCount(0);
  await cdp.send("Input.insertText", { text: "です" });
  await expect(line(page, "b")).toHaveText("Start writing here: です");
  await expect(emojiMenu(page)).toHaveCount(0);
});

test("on a phone the menu stays on screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await placeCaret(page, "a");
  await page.keyboard.type("some more words :smile");
  await expect(emojiMenu(page).getByRole("option").first()).toBeVisible();
  const box = (await emojiMenu(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
});
