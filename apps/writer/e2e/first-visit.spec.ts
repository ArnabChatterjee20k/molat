// What someone finds on a first visit: commands for all they selected, whose text the demo writes, the commands in
// reach, a way to take the text along, and a status line that tells the truth.
import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { expect, openWriter, test, waitUntilIdle } from "./fixtures.ts";

const surface = (page: Page) => page.locator(".molat-editor-surface");
const notes = (page: Page) => surface(page).locator('[data-block-id="notes"]');
const status = (page: Page) => page.locator("#status");
const command = (page: Page, name: string) => page.locator(".command-bar").getByRole("button", { name, exact: true });

/** Types three paragraphs and an empty last line under the title. */
async function writeParagraphs(page: Page): Promise<void> {
  await notes(page).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" one. More.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Second one. And more.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Short.");
  await page.keyboard.press("Enter");
}

test("Rewrite, Shorten and Expand do every paragraph selected with Ctrl+A, also with an empty last line", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=0");
  await writeParagraphs(page);
  await page.keyboard.press("ControlOrMeta+a");
  await command(page, "Rewrite").click();
  await waitUntilIdle(page);
  await expect(surface(page).locator("ins")).toHaveText(["Put simply, my notes: one. More.", "Put simply, second one. And more.", "Put simply, short."]);
  await expect(surface(page).locator("h1 del")).toHaveCount(0);
  await expect(status(page)).toHaveText("Suggested in 3 of 3 paragraphs. Accept or reject in the panel.");

  await command(page, "Rewrite").click();
  await waitUntilIdle(page);
  await expect(status(page)).toHaveText("These words already have a suggestion.");
  await page.getByRole("button", { name: "Reject all", exact: true }).click();
  await expect(surface(page).locator("ins")).toHaveCount(0);

  await surface(page).focus();
  await page.keyboard.press("ControlOrMeta+a");
  await command(page, "Shorten").click();
  await waitUntilIdle(page);
  await expect(surface(page).locator("ins")).toHaveText(["My notes: one.", "Second one."]);
  await expect(status(page)).toHaveText("Suggested in 2 of 3 paragraphs (1 had nothing to change). Accept or reject in the panel.");
  await page.getByRole("button", { name: "Reject all", exact: true }).click();
  await expect(status(page)).toHaveText("");

  await surface(page).focus();
  await page.keyboard.press("ControlOrMeta+a");
  await command(page, "Expand").click();
  await waitUntilIdle(page);
  await expect(surface(page).getByText("In practice, this means")).toHaveCount(3);
  await expect(status(page)).toContainText("Suggested after 3 paragraphs.");
  await page.getByRole("button", { name: "Accept all", exact: true }).click();
  await expect(surface(page).locator("p").nth(1)).toContainText("In practice, this means");
  await expect(status(page)).toHaveText("");
});

test("Cancel on the way keeps the paragraphs that are done, and stops the rest", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=0");
  await writeParagraphs(page);
  await page.evaluate(() => {
    let runs = 0;
    window.molatWriter.useModel({
      name: "slow-second",
      isDemo: false,
      async *run(_task, signal) {
        yield "New words";
        if (++runs === 2) await new Promise<void>((done) => signal?.addEventListener("abort", () => done(), { once: true }));
      },
    });
  });
  await page.keyboard.press("ControlOrMeta+a");
  await command(page, "Rewrite").click();
  await expect(status(page)).toHaveText("Rewriting… (2 of 3)");
  await page.locator("#cancel").click();
  await waitUntilIdle(page);
  await expect(status(page)).toHaveText("Cancelled. The suggestion made before that is still here.");
  await expect(surface(page).locator("ins")).toHaveText(["New words"]);
  await expect(surface(page).locator("p").nth(1)).toHaveText("Second one. And more.");
});

test("the demo model says at the brief and when it is done that the text isn't from the brief, until there is a key", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=0");
  const note = page.locator("#demo-note");
  await expect(note).toContainText("always writes the same sample");
  await page.getByRole("textbox", { name: "Brief" }).fill("A birthday invitation");
  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await expect(status(page)).toHaveText("Done. The demo model always writes this sample. For text of your own, add a key under Model.");
  await page.getByRole("radio", { name: "An outline" }).check();
  await expect(note).toBeHidden();
  await page.getByRole("radio", { name: "A brief" }).check();
  await page.getByRole("button", { name: "Add a key" }).click();
  await expect(page.locator("#key")).toBeFocused();
  await page.keyboard.type("not-a-real-key");
  await page.keyboard.press("Enter");
  await expect(note).toBeHidden();
});

for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
  test(`after a draft the commands and the status line are in the window, and never over the caret (${viewport.width} px)`, async ({ page, inputMode }) => {
    await page.setViewportSize(viewport);
    await openWriter(page, inputMode, "&stubDelay=0");
    await page.getByRole("button", { name: "Draft" }).click();
    await waitUntilIdle(page);
    await notes(page).click();
    await page.keyboard.press("ControlOrMeta+Home");
    for (const part of [command(page, "Rewrite"), command(page, "Check"), status(page)]) await expect(part).toBeInViewport({ ratio: 1 });
    const bar = page.locator("#command-bar");
    // How many lines there are depends on the machine's font.
    let block: string | undefined;
    for (let press = 0; block !== "notes" && press < 100; press++) {
      await page.keyboard.press("ArrowDown");
      const caret = await page.evaluate(() => {
        const { selection } = window.molatWriter.controller;
        const view = (document.getElementById("editor") as HTMLElement & { view: { rectOf(selection: unknown): { y: number; height: number } | null } }).view;
        const at = view.rectOf(selection);
        return { block: selection.kind === "text" ? selection.head.blockId : undefined, bottom: at && at.y + at.height };
      });
      block = caret.block;
      expect(caret.bottom).toBeLessThanOrEqual((await bar.boundingBox())!.y);
    }
    expect(block).toBe("notes");
    await expect(notes(page)).toBeInViewport();
  });
}

test("no two buttons of the command bar overlap at phone width, and each can be reached", async ({ page, inputMode }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openWriter(page, inputMode);
  const buttons = page.locator(".commands > button:visible, .commands > ui-menu button:visible");
  await expect(buttons).toHaveText(["Rewrite", "Shorten", "Expand", "Continue", "Change tone…", "Turn into…", "Skills", "Export…"]);
  const edges = await buttons.evaluateAll((all) => all.map((button) => {
    const { left, right } = button.getBoundingClientRect();
    return { left, right, isTextInside: button.scrollWidth <= button.clientWidth };
  }));
  for (const [index, { left, isTextInside }] of edges.entries()) {
    expect(isTextInside).toBe(true);
    if (index > 0) expect(left).toBeGreaterThanOrEqual(edges[index - 1]!.right);
  }
  await command(page, "Export…").click();
  await expect(page.getByRole("menuitem", { name: "Copy as Markdown" })).toBeInViewport({ ratio: 1 });
});

test("the text can be copied and downloaded as Markdown, without suggestions that aren't accepted", async ({ page, context, inputMode }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openWriter(page, inputMode, "&stubDelay=0");
  await notes(page).click();
  const exportAs = async (name: string) => {
    await command(page, "Export…").click();
    await page.getByRole("menuitem", { name }).click();
  };
  await exportAs("Copy as Markdown");
  await expect(status(page)).toHaveText("Copied as Markdown.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("# Launch post: offline sync\n\nMy notes:\n");

  await command(page, "Rewrite").click();
  await waitUntilIdle(page);
  const downloading = page.waitForEvent("download");
  await exportAs("Download Markdown");
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("launch-post-offline-sync.md");
  expect(readFileSync(await download.path(), "utf8")).toBe("# Launch post: offline sync\n\nMy notes:\n");
  await expect(status(page)).toHaveText("Downloaded launch-post-offline-sync.md. It has your text without the suggestion you haven't accepted.");

  await page.evaluate(() => Object.defineProperty(navigator.clipboard, "writeText", { value: () => Promise.reject(new Error("no")) }));
  await exportAs("Copy as Markdown");
  await expect(status(page)).toContainText("Use Download Markdown instead.");
});

test("Shorten that changes nothing says so, and the status line clears once a suggestion is accepted or rejected", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=0");
  await notes(page).click();
  await command(page, "Shorten").click();
  await waitUntilIdle(page);
  await expect(status(page)).toHaveText("The agent found nothing to shorten. Your text is as it was.");
  await expect(surface(page).locator("ins, del")).toHaveCount(0);
  await expect(notes(page)).toHaveText("My notes:");
  for (const answer of ["Accept", "Reject"]) {
    await command(page, "Rewrite").click();
    await waitUntilIdle(page);
    await expect(status(page)).toHaveText("Suggested. Accept or reject it on the card.");
    await page.locator("#card").getByRole("button", { name: `${answer} suggestion` }).click();
    await expect(status(page)).toHaveText("");
  }
});
