// Undoing and redoing a lot with the keyboard in the demo's two synced editors, and what is left to press when a redo is refused (#833).
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const linesIn = (page: Page, pane: "a" | "b") =>
  page.evaluate((name) => {
    const lines: string[] = [];
    const visit = (blocks: readonly { children?: readonly unknown[]; content?: readonly unknown[] }[]): void =>
      blocks.forEach((block) => (block.children ? visit(block.children as typeof blocks) : block.content && lines.push(block.content.map((inline) => (inline as { text?: string }).text ?? "*").join(""))));
    visit(window.molatDemo[name].doc.blocks);
    return lines;
  }, pane);

const can = (page: Page, command: "undo" | "redo") => page.evaluate((name) => window.molatDemo.a.can(name), command);

/** Presses a shortcut until the editor has nothing left to undo or redo. */
async function pressAll(page: Page, keys: string, command: "undo" | "redo"): Promise<void> {
  for (let i = 0; i < 100 && (await can(page, command)); i++) await page.keyboard.press(keys);
  expect(await can(page, command)).toBe(false);
}

async function startLine(page: Page, inputMode: string): Promise<void> {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const { a } = window.molatDemo;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const caret = { blockId: "title", offset: 0 };
    a.apply({ ops: [], actor: a.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
  });
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
}

test("ten lines come back after undoing and redoing everything", async ({ page, inputMode }) => {
  await startLine(page, inputMode);
  for (let i = 1; i <= 10; i++) {
    await page.keyboard.type(`Line ${i} of it`);
    if (i < 10) await page.keyboard.press("Enter");
  }
  const typed = await linesIn(page, "a");
  expect(typed).toContain("Line 10 of it");
  await pressAll(page, "ControlOrMeta+z", "undo");
  expect((await linesIn(page, "a")).join("\n")).not.toContain("Line");
  await pressAll(page, "ControlOrMeta+Shift+z", "redo");
  expect(await linesIn(page, "a")).toEqual(typed);
  await expect.poll(() => linesIn(page, "b")).toEqual(typed);
});

test("a redo that is too much work turns the button off until something changes, and undo still works", async ({ page, inputMode }) => {
  await startLine(page, inputMode);
  await page.keyboard.type("start");
  await page.evaluate(() => window.molatDemo.a.run("insertText", { text: Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n") }));
  await page.keyboard.press("ControlOrMeta+z");
  await page.evaluate(() => {
    const { b } = window.molatDemo;
    const line = [...b.doc.blocks].reverse().find((block) => block.content?.some((inline) => "text" in inline && inline.text.startsWith("start")))!;
    const caret = { blockId: line.id, offset: 2 };
    b.apply({ ops: [], actor: b.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    b.run("splitBlock");
  });
  await expect.poll(() => linesIn(page, "a")).toContain("art");
  const redoButton = page.locator('molat-toolbar[aria-label="Ana\'s formatting"] [data-action="redo"] button');
  await expect(redoButton).toBeEnabled();
  const before = await linesIn(page, "a");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  expect(await linesIn(page, "a")).toEqual(before);
  await expect(redoButton).toBeDisabled();

  await page.keyboard.press("ControlOrMeta+z");
  expect(await linesIn(page, "a")).not.toEqual(before);
  await expect(redoButton).toBeEnabled();
});
