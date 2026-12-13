import { test as base, expect, type Page } from "@playwright/test";
import type { Selection } from "@molat/engine";

export interface InputModeOption {
  /** Which input path the view uses: each project sets it, so Chromium runs both. */
  inputMode: "auto" | "editcontext" | "contenteditable";
}

export const test = base.extend<InputModeOption>({
  inputMode: ["auto", { option: true }],
});
export { expect };

/** Opens the editing page on two paragraphs, "one" (p1) and "two" (p2). */
export async function openPlain(page: Page, inputMode: InputModeOption["inputMode"]): Promise<void> {
  await page.goto(`/editing.html?input=${inputMode}&doc=plain`);
  await page.waitForFunction(() => !!window.molat);
}

export function docText(page: Page): Promise<string> {
  return page.evaluate(() => window.molat.text());
}

export function modelSelection(page: Page): Promise<Selection> {
  return page.evaluate(() => window.molat.controller.selection);
}

export function domSelection(page: Page): Promise<Selection | null> {
  return page.evaluate(() => window.molat.view.selectionFromDOM());
}

export function inputMode(page: Page): Promise<string> {
  return page.evaluate(() => window.molat.view.inputMode);
}

/** Commands the view ran on the controller, in order. */
export function commands(page: Page): Promise<{ command: string; args?: Record<string, unknown> }[]> {
  return page.evaluate(() => window.molat.controller.calls.map((c) => ({ ...c })) as { command: string; args?: Record<string, unknown> }[]);
}

/** Focuses the editor and puts the caret (or a range) at the given points through the model. */
export async function select(page: Page, anchor: [string, number], head: [string, number] = anchor): Promise<void> {
  await page.evaluate(
    ([a, h]) => {
      window.molat.view.focus();
      window.molat.controller.apply({
        ops: [],
        actor: { kind: "user", id: "e2e" },
        selectionAfter: { kind: "text", anchor: { blockId: a[0], offset: a[1] }, head: { blockId: h[0], offset: h[1] } },
      });
    },
    [anchor, head] as const,
  );
}

/** The text of each block element in the editor, as the user sees it. */
export function domBlocks(page: Page): Promise<string[]> {
  return page.locator("#editor [data-block-id]").allTextContents();
}
