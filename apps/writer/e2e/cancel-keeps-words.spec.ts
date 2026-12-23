import type { Page } from "@playwright/test";
import { expect, openWriter, test, waitUntilIdle } from "./fixtures.ts";

test.beforeEach(async ({ browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
});

const surface = (page: Page) => page.locator(".molat-editor-surface");
const notes = (page: Page) => surface(page).locator('[data-block-id="notes"]');
const status = (page: Page) => page.locator("#status");

/** A model that writes two paragraphs and then waits until it is cancelled, or fails when the page says so. */
async function useWaitingModel(page: Page): Promise<void> {
  await page.evaluate(() =>
    window.molatWriter.useModel({
      name: "waiting-model",
      isDemo: false,
      async *run(_task, signal) {
        yield "The first paragraph.\n\nThe second paragraph.\n\nThe thi";
        await new Promise<void>((_, reject) => {
          signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
          document.addEventListener("model-fails", () => reject(new Error("the connection was lost")), { once: true });
        });
      },
    }),
  );
}

async function typeInFirstParagraph(page: Page): Promise<void> {
  const second = surface(page).locator("p", { hasText: "The second paragraph." });
  await expect(second).toBeVisible();
  await surface(page).locator("p", { hasText: "The first paragraph." }).click();
  await page.keyboard.press("Home");
  await page.keyboard.type("Zebra mine ");
}

test("Cancel keeps the paragraph the person typed in, takes the rest, and undo and redo work on their words", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await useWaitingModel(page);
  await page.getByRole("button", { name: "Draft" }).click();
  await typeInFirstParagraph(page);
  await page.locator(".molat-stream-status-cancel").click();
  await waitUntilIdle(page);
  await expect(status(page)).toHaveText("Cancelled. What you changed in the agent's text is still here.");
  const kept = surface(page).locator("p", { hasText: "The first paragraph." });
  await expect(kept).toHaveText("Zebra mine The first paragraph.");
  await expect(surface(page)).not.toContainText("The second paragraph.");
  await expect(notes(page)).toHaveText("My notes:");
  // The caret is still in it.
  await page.keyboard.type("too ");
  await expect(kept).toHaveText("Zebra mine too The first paragraph.");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(kept).toHaveText(/The first paragraph\.$/);
  await expect(surface(page)).not.toContainText("The second paragraph.");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(kept).toHaveText("Zebra mine too The first paragraph.");
});

test("a paragraph the person made bold stays after Cancel; without a change everything goes", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await useWaitingModel(page);
  for (const isChanged of [false, true]) {
    await page.getByRole("button", { name: "Draft" }).click();
    const second = surface(page).locator("p", { hasText: "The second paragraph." });
    await second.click({ clickCount: 3 });
    if (isChanged) await page.keyboard.press("ControlOrMeta+b");
    await page.locator(".molat-stream-status-cancel").click();
    await waitUntilIdle(page);
    await expect(surface(page)).not.toContainText("The first paragraph.");
    await expect(second).toHaveCount(isChanged ? 1 : 0);
    await expect(status(page)).toHaveText(isChanged ? "Cancelled. What you changed in the agent's text is still here." : "Cancelled.");
  }
  await expect(surface(page).locator("strong")).toHaveText("The second paragraph.");
});

test("Remove what arrived after a failed draft keeps the paragraph the person typed in", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await useWaitingModel(page);
  await page.getByRole("button", { name: "Draft" }).click();
  await typeInFirstParagraph(page);
  await page.evaluate(() => document.dispatchEvent(new Event("model-fails")));
  await waitUntilIdle(page);
  await page.locator("#remove-partial").click();
  await expect(status(page)).toHaveText("Removed what the agent wrote, except what you changed.");
  await expect(surface(page).locator("p", { hasText: "The first paragraph." })).toHaveText("Zebra mine The first paragraph.");
  await expect(surface(page)).not.toContainText("The second paragraph.");
});

test("Start over while the agent drafts: one undo brings back what the person typed in its paragraph", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await useWaitingModel(page);
  await page.getByRole("button", { name: "Draft" }).click();
  await typeInFirstParagraph(page);
  await page.getByRole("button", { name: "Start over" }).click();
  await waitUntilIdle(page);
  await expect(surface(page)).not.toContainText("Zebra mine");
  await expect(status(page)).toHaveText("Started over. Undo brings your text back.");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(surface(page).locator("p", { hasText: "The first paragraph." })).toHaveText("Zebra mine The first paragraph.");
  await expect(notes(page)).toHaveText("My notes:");
});

test("rejecting an Expand half way keeps the words typed in it, and the agent stops", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await useWaitingModel(page);
  await notes(page).click();
  await page.getByRole("button", { name: "Expand" }).click();
  await typeInFirstParagraph(page);
  await page.locator('molat-suggestions-panel [data-action="reject"]').first().click();
  await expect(surface(page)).not.toContainText("The second paragraph.");
  await expect(surface(page).locator("p", { hasText: "Zebra mine" })).toHaveText(/^Zebra mine\s*$/);
  await page.locator(".molat-stream-status-cancel").click();
  await waitUntilIdle(page);
  await expect(surface(page).locator("p", { hasText: "Zebra mine" })).toHaveText(/^Zebra mine\s*$/);
});

test("the person's words in a list made from their paragraph are still theirs", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=0");
  await notes(page).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" We utilize it. It is really fast.");
  await page.getByRole("button", { name: "Turn into" }).click();
  await page.getByRole("menuitem", { name: "List" }).click();
  await waitUntilIdle(page);
  await page.locator('molat-suggestions-panel [data-action="accept"]').first().click();
  await expect(surface(page).locator("li")).not.toHaveCount(0);
  await page.getByRole("button", { name: "Choose what to check" }).click();
  await page.getByRole("menuitem", { name: "Only what the agent wrote" }).click();
  await waitUntilIdle(page);
  await expect(status(page)).toHaveText("The agent has not written anything here yet.");
  await expect(surface(page).locator("del")).toHaveCount(0);
});
