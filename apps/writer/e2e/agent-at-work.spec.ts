import type { Page } from "@playwright/test";
import { expect, openWriter, test, waitUntilIdle } from "./fixtures.ts";

test.beforeEach(async ({ browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
});

const surface = (page: Page) => page.locator(".molat-editor-surface");
const notes = (page: Page) => surface(page).locator('[data-block-id="notes"]');
const caret = (page: Page) => page.locator(".molat-peer:not([data-away])");

async function checkOnly(page: Page, what: string): Promise<void> {
  await page.getByRole("button", { name: "Choose what to check" }).click();
  await page.getByRole("menuitem", { name: what }).click();
  await waitUntilIdle(page);
}

test("Check over only what the agent wrote leaves the person's words alone, also in the agent's paragraph and after a reload", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=0");
  await checkOnly(page, "Only what the agent wrote");
  await expect(page.locator("#status")).toHaveText("The agent has not written anything here yet.");
  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await notes(page).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" In order to utilize it.");
  // Into the agent's own last paragraph.
  await surface(page).locator("p", { hasText: "Update to the latest version" }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" It is really fast.");
  await page.waitForTimeout(500);
  await page.reload();
  await page.waitForFunction(() => !!window.molatWriter);

  await checkOnly(page, "Only what the agent wrote");
  await expect(page.locator("#status")).toHaveText("Checked what the agent wrote: 6 suggestions, 1 about your own words left out.");
  await expect(surface(page).locator("del")).toHaveText(["In order to", "utilize", "there is many teams", "really fast", "a lot of edits", "Your changes is never lost"]);
  await expect(notes(page).locator("del")).toHaveCount(0);
  // A check only suggests, and the whole document can still be asked for.
  await checkOnly(page, "The whole document");
  await expect(notes(page).locator("del")).toHaveText(["In order to", "utilize"]);
});

test("Check over the selection asks for one when there is none", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=0");
  await notes(page).click();
  await checkOnly(page, "The selection");
  await expect(page.locator("#status")).toHaveText("Select some text first.");
});

test("the agent has a caret with its name at the end of its words while it drafts, and it stays there while the person types", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=60");
  await expect(caret(page)).toHaveCount(0);
  await page.getByRole("button", { name: "Draft" }).click();
  await expect(caret(page)).toHaveCount(1);
  await expect(caret(page).locator(".molat-peer-name")).toHaveAttribute("data-name", "Molat Writer (demo-stub)");
  await notes(page).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" mine");
  /** How far the caret is from the end of the last thing the agent wrote, in pixels. */
  const distance = () =>
    page.evaluate(() => {
      const box = document.querySelector(".molat-peer:not([data-away])")?.getBoundingClientRect();
      const blocks = [...document.querySelectorAll(".molat-editor-surface [data-block-id]")].filter((block) => !block.querySelector("[data-block-id]"));
      const last = document.createRange();
      last.selectNodeContents(blocks.filter((block) => !["title", "notes"].includes((block as HTMLElement).dataset.blockId!)).at(-1)!);
      const end = [...last.getClientRects()].at(-1)!;
      return box ? Math.round(Math.max(Math.abs(box.left - end.right), Math.max(0, box.top - end.bottom, end.top - box.bottom))) : -1;
    });
  await expect(surface(page).locator("h2")).toHaveCount(2);
  await expect.poll(distance).toBeLessThanOrEqual(3);
  await expect.poll(distance).toBeGreaterThanOrEqual(0);
  await expect(notes(page)).toHaveText("My notes: mine");
  // The person's own caret did not move.
  await page.keyboard.type("!");
  await expect(notes(page)).toHaveText("My notes: mine!");
  await waitUntilIdle(page);
  await expect(caret(page)).toHaveCount(0);
});

test("the agent's caret goes along a rewrite and is gone after Cancel", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=400");
  await notes(page).click();
  await page.getByRole("button", { name: "Rewrite" }).click();
  await expect(notes(page).locator("ins")).toContainText("Put");
  await expect(caret(page)).toHaveCount(1);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await waitUntilIdle(page);
  await expect(caret(page)).toHaveCount(0);
});

test("Start over while the agent works says that undo brings the text back, and the next run has its own message", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=300");
  await notes(page).click();
  await page.getByRole("button", { name: "Turn into" }).click();
  await page.getByRole("menuitem", { name: "Table" }).click();
  await expect(page.locator("#status")).toHaveText("Turning it into a table…");
  await page.getByRole("button", { name: "Start over" }).click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toHaveText("Started over. Undo brings your text back.");
  await page.getByRole("button", { name: "Turn into" }).click();
  await page.getByRole("menuitem", { name: "Table" }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toHaveText("Cancelled.");
});
