import { test as base, expect, type Locator, type Page } from "@playwright/test";

export interface InputModeOption {
  /** Which input path the view uses: each project sets it, so Chromium runs both. */
  inputMode: "auto" | "editcontext" | "contenteditable";
}

export const test = base.extend<InputModeOption>({
  inputMode: ["auto", { option: true }],
});
export { expect };

/** One live piece of the page, by its `data-live` name. */
export type PieceName = "opening" | "people" | "suggestions" | "report" | "ledger" | "agent";
export const pieceOf = (page: Page, name: PieceName): Locator => page.locator(`[data-live=${name}]`);

/** A block in a piece's editor. The slides hold the report's blocks too, so this looks only in editors. */
export const blockIn = (piece: Locator, id: string): Locator => piece.locator(`molat-editor [data-block-id="${id}"]`);

/** Scrolls to a piece and waits until its editor is there. Blocks off screen are drawn when they come into view, so that has happened too. */
export async function openPiece(page: Page, name: PieceName): Promise<Locator> {
  const piece = pieceOf(page, name);
  // The other pieces load on the way down and may change height, so the page is scrolled again once this one is there.
  for (let pass = 0; pass < 2; pass++) {
    await piece.evaluate((element) => element.scrollIntoView({ block: "start" }));
    await expect(piece).toHaveAttribute("data-ready", "");
  }
  await expect(piece.locator(".molat-editor-surface").first()).toBeVisible();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return piece;
}

/** Opens the landing page and waits until the real editor holds the first screen. */
export async function openPage(page: Page, inputMode: InputModeOption["inputMode"]): Promise<Locator> {
  await page.goto(`?input=${inputMode}`);
  return openPiece(page, "opening");
}

export async function waitUntilAgentIsDone(page: Page): Promise<void> {
  await expect(pieceOf(page, "opening")).toHaveAttribute("data-agent", "done", { timeout: 25_000 });
}

/** Types at the end of a block that is one line long. */
export async function typeAtEnd(page: Page, block: Locator, text: string): Promise<void> {
  await block.click();
  await page.keyboard.press("End");
  await page.keyboard.type(text);
}
