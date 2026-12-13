import { expect, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode: mode }) => {
  await page.goto(`/?input=${mode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

test("the demo's editors are named text boxes, and Mod+B in one is announced", async ({ page }) => {
  await expect(page.getByRole("textbox", { name: "Ana" })).toHaveCount(1);
  await expect(page.getByRole("textbox", { name: "Ben" })).toHaveCount(1);

  // Select the first paragraph's first word in Ana's pane, through its editor.
  await page.evaluate(() => {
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
  });
  const announcements = page.locator("#pane-a .molat-format-announcements");
  await expect(announcements).toHaveAttribute("aria-live", "polite");
  await page.keyboard.press("ControlOrMeta+b");
  await expect(announcements).toHaveText("Bold on");
  await page.keyboard.press("ControlOrMeta+b");
  await expect(announcements).toHaveText("Bold off");
  // The other pane's region stays quiet: its editor doesn't have focus.
  await expect(page.locator("#pane-b .molat-format-announcements")).toHaveText("");
});
