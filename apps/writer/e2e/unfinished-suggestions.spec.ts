// Accepting and rejecting while the agent still writes: no half sentence becomes part of the text.
import type { Page } from "@playwright/test";
import { expect, openWriter, test, waitUntilIdle } from "./fixtures.ts";

const surface = (page: Page) => page.locator(".molat-editor-surface");
const notes = (page: Page) => surface(page).locator('[data-block-id="notes"]');
const status = (page: Page) => page.locator("#status");
const command = (page: Page, name: string) => page.locator(".command-bar").getByRole("button", { name, exact: true });
const inPanel = (page: Page, name: string) => page.locator("molat-suggestions-panel").getByRole("button", { name, exact: true });

/** A model that answers each question, but stops halfway through the second until `goOn`: in a sentence, or for Expand after the first of two paragraphs. */
async function useHaltingModel(page: Page, name: "Rewrite" | "Expand"): Promise<void> {
  await page.evaluate((isExpand) => {
    let answers = 0;
    window.molatWriter.useModel({
      name: "halting-model",
      isDemo: false,
      async *run(_task, signal) {
        const answer = ++answers;
        yield isExpand ? `Answer ${answer} is long.\n\nIts` : `Answer ${answer} is`;
        if (answer === 2) await new Promise<void>((resolve, reject) => {
          document.addEventListener("model-goes-on", () => resolve(), { once: true });
          signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
        });
        yield isExpand ? ` end ${answer}.` : " whole.";
      },
    });
  }, name === "Expand");
}
const goOn = (page: Page) => page.evaluate(() => void document.dispatchEvent(new Event("model-goes-on")));

/** Three paragraphs, all selected, and the command run until the agent is halfway through the second. */
async function runHalfway(page: Page, name: "Rewrite" | "Expand"): Promise<void> {
  await useHaltingModel(page, name);
  await notes(page).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" one.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Two.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Three.");
  await page.keyboard.press("ControlOrMeta+a");
  await command(page, name).click();
  await expect(surface(page)).toContainText("Answer 2 is");
}

for (const name of ["Rewrite", "Expand"] as const) {
  test(`Accept all halfway through ${name} accepts what is finished, and the rest when it is done`, async ({ page, inputMode }) => {
    await openWriter(page, inputMode);
    await runHalfway(page, name);
    await inPanel(page, "Accept all").click();
    await expect(status(page)).toHaveText("Accepted the finished suggestions. The one the agent is still writing is left.");
    await expect(page.locator("molat-suggestions-panel")).toContainText("Suggestions (1)");
    await goOn(page);
    await waitUntilIdle(page);
    await expect(page.locator("molat-suggestions-panel")).toContainText("Suggestions (2)");
    await inPanel(page, "Accept all").click();
    await expect(page.locator("molat-suggestions-panel")).toContainText("No suggestions.");
    await expect(surface(page).locator("p")).toHaveText(
      name === "Rewrite"
        ? ["Answer 1 is whole.", "Answer 2 is whole.", "Answer 3 is whole."]
        : ["My notes: one.", "Answer 1 is long.", "Its end 1.", "Two.", "Answer 2 is long.", "Its end 2.", "Three.", "Answer 3 is long.", "Its end 3."],
    );
  });
}

test("Reject all halfway leaves the one being written, and Cancel then says nothing of suggestions that are gone", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await runHalfway(page, "Rewrite");
  await inPanel(page, "Reject all").click();
  await expect(status(page)).toHaveText("Rejected the finished suggestions. The one the agent is still writing is left.");
  await expect(surface(page)).not.toContainText("Answer 1");
  await expect(surface(page)).toContainText("Answer 2 is");
  await page.locator("#cancel").click();
  await waitUntilIdle(page);
  await expect(status(page)).toHaveText("Cancelled.");
  await expect(surface(page).locator("p")).toHaveText(["My notes: one.", "Two.", "Three."]);
});

test("the unfinished one can't be accepted from its row, its card or the keyboard", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await runHalfway(page, "Rewrite");
  const still = "The agent is still writing this suggestion. Accept it when it is done.";
  const clearStatus = () => page.evaluate(() => void (document.getElementById("status")!.textContent = ""));
  await page.locator("[data-suggestion]", { hasText: "Answer 2" }).locator('[data-action="accept"]').click();
  await expect(status(page)).toHaveText(still);
  await clearStatus();
  await surface(page).locator("ins", { hasText: "Answer 2" }).click();
  await page.locator('molat-suggestion-card [data-action="accept"]').click();
  await expect(status(page)).toHaveText(still);
  await clearStatus();
  await surface(page).locator("ins", { hasText: "Answer 2" }).click();
  await page.keyboard.press("ControlOrMeta+Alt+Enter");
  await expect(status(page)).toHaveText(still);
  await expect(surface(page).locator("ins", { hasText: "Answer 2 is" })).toHaveCount(1);
  await goOn(page);
  await waitUntilIdle(page);
  await expect(surface(page).locator("ins")).toHaveText(["Answer 1 is whole.", "Answer 2 is whole.", "Answer 3 is whole."]);
});
