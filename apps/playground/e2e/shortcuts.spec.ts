import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode: mode }) => {
  await page.goto(`/?input=${mode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

/** Focuses Ana's editor and selects the first three characters of its first paragraph; returns that block's id. */
function selectInAna(page: Page): Promise<string> {
  return page.evaluate(() => {
    const editor = window.molatDemo.a;
    const first = editor.doc.blocks.find((block) => block.type === "paragraph" && (block.content ?? []).some((inline) => "text" in inline && inline.text.length > 3))!;
    // The headless editor can't take focus; the <molat-editor> showing it can.
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    editor.apply({
      ops: [],
      actor: editor.actor,
      addToHistory: false,
      selectionAfter: { kind: "text", anchor: { blockId: first.id, offset: 0 }, head: { blockId: first.id, offset: 3 } },
    });
    return first.id;
  });
}

/** The type of the top-level block holding `blockId` in Ana's document. */
function topLevelTypeOf(page: Page, blockId: string): Promise<string | undefined> {
  return page.evaluate((id) => {
    const contains = (block: (typeof window.molatDemo.a.doc.blocks)[number]): boolean => block.id === id || (block.children ?? []).some(contains);
    return window.molatDemo.a.doc.blocks.find(contains)?.type;
  }, blockId);
}

test("Mod+Shift+8, 7 and 9 turn the paragraph into a bulleted, numbered and to-do list", async ({ page }) => {
  const id = await selectInAna(page);
  await page.keyboard.press("ControlOrMeta+Shift+Digit8");
  await expect.poll(() => topLevelTypeOf(page, id)).toBe("bullet_list");
  await page.keyboard.press("ControlOrMeta+Shift+Digit7");
  await expect.poll(() => topLevelTypeOf(page, id)).toBe("ordered_list");
  await page.keyboard.press("ControlOrMeta+Shift+Digit9");
  await expect.poll(() => topLevelTypeOf(page, id)).toBe("task_list");
  await page.keyboard.press("ControlOrMeta+Shift+Digit9");
  await expect.poll(() => topLevelTypeOf(page, id)).toBe("paragraph");
});

test("Mod+K opens Ana's link popover, not Ben's, with focus in its field", async ({ page }) => {
  await selectInAna(page);
  await expect(page.locator('section.pane:has(#pane-a) molat-toolbar ui-toolbar-button[data-action="link"]')).not.toHaveAttribute("disabled");
  await page.keyboard.press("ControlOrMeta+k");
  const isEditing = (id: string) => page.evaluate((id) => (document.getElementById(id) as HTMLElement & { isEditing: boolean }).isEditing, id);
  await expect.poll(() => isEditing("pane-a-links")).toBe(true);
  expect(await isEditing("pane-b-links")).toBe(false);
  await expect(page.getByRole("textbox", { name: "Link address" }).first()).toBeFocused();
});

/** Puts the caret in Ana's first paragraph, then selects its first three characters and presses a key in one go, before the browser has announced the selection. */
async function selectAndPress(page: Page, key: { key: string; code: string; ctrlKey: boolean; altKey?: boolean }): Promise<void> {
  const id = await selectInAna(page);
  await page.evaluate(
    ({ id, key }) => {
      const editor = window.molatDemo.a;
      const caret = { blockId: id, offset: 0 };
      editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
      const block = document.querySelector(`#pane-a [data-block-id="${id}"]`)!;
      const text = document.createTreeWalker(block, NodeFilter.SHOW_TEXT).nextNode()!;
      getSelection()!.setBaseAndExtent(text, 0, text, 3);
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { ...key, bubbles: true, cancelable: true, composed: true }));
    },
    { id, key },
  );
}

test("Mod+K right after selecting words links those words", async ({ page }) => {
  await selectAndPress(page, { key: "k", code: "KeyK", ctrlKey: true });
  await expect(page.getByRole("textbox", { name: "Link address" })).toBeFocused();
  await page.keyboard.type("example.com/late");
  await page.keyboard.press("Enter");
  const link = page.locator('#pane-a a[href="https://example.com/late"]');
  await expect(link).toHaveCount(1);
  expect((await link.textContent())!.length).toBe(3);
});

test("Mod+Alt+M right after selecting words starts a comment on those words", async ({ page }) => {
  await selectAndPress(page, { key: "m", code: "KeyM", ctrlKey: true, altKey: true });
  await expect(page.getByRole("textbox", { name: "Comment" })).toBeFocused();
  await page.keyboard.type("Which one?");
  await page.keyboard.press("ControlOrMeta+Enter");
  const commented = () =>
    page.evaluate(() => {
      const runs = window.molatDemo.a.doc.blocks.find((block) => block.type === "paragraph" && (block.content ?? []).some((inline) => "text" in inline && inline.text.length >= 3))!.content!;
      return runs.flatMap((inline) => ("text" in inline && inline.marks?.some((mark) => mark.type === "comment") ? [inline.text.length] : []));
    });
  await expect.poll(commented).toEqual([3]);
});
