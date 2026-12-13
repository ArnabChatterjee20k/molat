import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode: mode, browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
  await page.goto(`/?input=${mode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

/** Focuses Ana's editor and selects `from` to `to` of a block (a caret when `to` is left out), through her editor. */
function selectInAna(page: Page, blockId: string, from: number, to = from): Promise<void> {
  return page.evaluate(
    ([blockId, from, to]) => {
      const editor = window.molatDemo.a;
      (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
      editor.apply({
        ops: [],
        actor: editor.actor,
        addToHistory: false,
        selectionAfter: { kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } },
      });
    },
    [blockId, from, to] as const,
  );
}

test("Ana comments on a word, replies and resolves with the keyboard, and Ben sees the thread", async ({ page }) => {
  const anaText = page.getByRole("textbox", { name: "Ana" });
  const marked = page.locator('#pane-a [data-block-id="title"] [data-comment-thread]');

  // Mod+Alt+M over "Welcome": a box for the comment opens with the focus in it.
  await selectInAna(page, "title", 0, 7);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  const compose = page.getByRole("textbox", { name: "Comment" });
  await expect(compose).toBeFocused();
  await page.keyboard.type("Is a rename better?");
  await page.keyboard.press("ControlOrMeta+Enter");

  // The words carry the thread, the box is gone, and Ana is back in the text.
  await expect(marked).toHaveText("Welcome");
  await expect(compose).toBeHidden();
  await expect(anaText).toBeFocused();

  // Both panes list the thread, with the words it was started on; Ben's mark arrived through the shared document.
  await expect(page.locator("#pane-a-panel .molat-comment-item")).toContainText(["Welcome"]);
  await expect(page.locator("#pane-a-panel .molat-comment-item")).toContainText(["Is a rename better?"]);
  await expect(page.locator("#pane-b-panel .molat-comment-item")).toContainText(["Is a rename better?"]);

  // The caret in the words opens the thread beside them without taking the focus; Tab goes into the reply box.
  await selectInAna(page, "title", 3);
  const reply = page.getByRole("textbox", { name: "Reply" });
  await expect(reply).toBeVisible();
  await expect(anaText).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(reply).toBeFocused();
  await page.keyboard.type("Keep it.");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.locator(".molat-comment-popover-content .molat-comment-body")).toHaveText(["Is a rename better?", "Keep it."]);

  // Escape closes it and returns to the text.
  await page.keyboard.press("Escape");
  await expect(reply).toBeHidden();
  await expect(anaText).toBeFocused();

  // Choosing the thread in the panel selects its words.
  await page.locator("#pane-a-panel .molat-comment-item").click();
  expect(await page.evaluate(() => window.molatDemo.a.selection)).toEqual({
    kind: "text",
    anchor: { blockId: "title", offset: 0 },
    head: { blockId: "title", offset: 7 },
  });

  // Mod+Alt+M with the caret in the words opens the thread again; Resolve closes it and un-highlights the words.
  await selectInAna(page, "title", 3);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await expect(reply).toBeFocused();
  await page.getByRole("button", { name: "Resolve", exact: true }).click();
  await expect(reply).toBeHidden();
  await expect(page.locator("#pane-a-panel summary")).toHaveText("Resolved (1)");
  await expect(page.locator("#pane-a-panel ol[data-open] li")).toHaveCount(0);
  await expect(marked).toHaveText("Welcome");
  await expect(marked).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
});
