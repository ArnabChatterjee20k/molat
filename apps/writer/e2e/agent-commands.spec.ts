import type { Page } from "@playwright/test";
import { expect, openWriter, test, waitUntilIdle } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode, browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
  await openWriter(page, inputMode, "&stubDelay=0");
});

const surface = (page: Page) => page.locator(".molat-editor-surface");
const notes = (page: Page) => surface(page).locator('[data-block-id="notes"]');
const status = (page: Page) => page.locator("#status");

/** Reloads once the last changes have had the time to reach the disk. */
async function reload(page: Page): Promise<void> {
  await page.waitForTimeout(500);
  await page.reload();
  await page.waitForFunction(() => !!window.molatWriter);
}

async function writeNotes(page: Page): Promise<void> {
  await notes(page).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Saved first. Merged later.");
}

test("Change tone suggests the selected words in that tone, as the agent, and typing goes on in the text", async ({ page }) => {
  await writeNotes(page);
  for (let i = 0; i < "Merged later.".length; i++) await page.keyboard.press("Shift+ArrowLeft");
  await page.getByRole("button", { name: "Change tone" }).click();
  await page.getByRole("menuitem", { name: "Formal" }).click();
  await waitUntilIdle(page);
  await expect(notes(page).locator("del")).toHaveText("Merged later.");
  await expect(notes(page).locator("ins")).toHaveText("Please note that merged later.");
  await expect(surface(page)).toBeFocused();
  const last = await page.evaluate(() => window.molatWriter.changes.filter((change) => change.docChanged).at(-1)!.actor);
  expect(last).toMatchObject({ kind: "agent", id: "molat-writer" });
});

for (const [name, run] of [
  ["Shorten", (page: Page) => page.getByRole("button", { name: "Shorten" }).click()],
  ["Expand", (page: Page) => page.getByRole("button", { name: "Expand" }).click()],
  ["Turn into a table", async (page: Page) => {
    await page.getByRole("button", { name: "Turn into" }).click();
    await page.getByRole("menuitem", { name: "Table" }).click();
  }],
] as const) {
  test(`undo right after ${name} takes the suggestion away, the next undo the typing, and redo brings both back`, async ({ page }) => {
    await writeNotes(page);
    await run(page);
    await waitUntilIdle(page);
    const listed = page.locator("#panel li[data-suggestion]");
    await expect(listed.first()).toBeVisible();
    const suggested = await surface(page).innerText();
    await surface(page).focus();
    await page.keyboard.press("Control+z");
    await expect(listed).toHaveCount(0);
    await expect(surface(page).locator("ins, del")).toHaveCount(0);
    await expect(notes(page)).toHaveText("My notes: Saved first. Merged later.");
    await page.keyboard.press("Control+z");
    await expect(notes(page)).toHaveText("My notes:");
    await page.keyboard.press("Control+Shift+z");
    await expect(notes(page)).toHaveText("My notes: Saved first. Merged later.");
    await page.keyboard.press("Control+Shift+z");
    await expect(listed.first()).toBeVisible();
    await expect.poll(() => surface(page).innerText()).toBe(suggested);
  });
}

test("undo and redo go through typing, a suggestion and accepting it, each in its turn", async ({ page }) => {
  await writeNotes(page);
  const texts = [await notes(page).innerText()];
  await page.getByRole("button", { name: "Shorten" }).click();
  await waitUntilIdle(page);
  texts.push(await notes(page).innerText());
  await page.locator("#panel").getByRole("button", { name: "Accept", exact: true }).first().click();
  await expect(surface(page).locator("ins, del")).toHaveCount(0);
  texts.push(await notes(page).innerText());
  await surface(page).focus();
  for (const [key, at] of [["Control+z", 1], ["Control+z", 0], ["Control+Shift+z", 1], ["Control+Shift+z", 2]] as const) {
    await page.keyboard.press(key);
    await expect.poll(() => notes(page).innerText()).toBe(texts[at]);
  }
});

for (const { name, isCancelled, count } of [{ name: "Rewrite", isCancelled: false, count: 3 }, { name: "Shorten", isCancelled: false, count: 2 }, { name: "Expand", isCancelled: false, count: 3 }, { name: "Rewrite", isCancelled: true, count: 1 }, { name: "Expand", isCancelled: true, count: 1 }]) {
  test(`one undo takes back all that ${name} suggested in three paragraphs${isCancelled ? ", also when it was cancelled on the way" : ""}`, async ({ page }) => {
    await writeNotes(page);
    for (const text of ["Second one. And more.", "Short."]) {
      await page.keyboard.press("Enter");
      await page.keyboard.type(text);
    }
    if (isCancelled) {
      await page.evaluate(() => {
        let runs = 0;
        window.molatWriter.useModel({
          name: "slow-second",
          isDemo: false,
          async *run(_task, signal) {
            yield "New words\n\n";
            if (++runs === 2) await new Promise<void>((done) => signal?.addEventListener("abort", () => done(), { once: true }));
          },
        });
      });
    }
    const suggested = () => page.evaluate(() => JSON.stringify(window.molatWriter.controller.doc).match(/"suggestion":"[^"]+"/g)?.filter((id, at, all) => all.indexOf(id) === at).length ?? 0);
    const before = await surface(page).innerText();
    await page.keyboard.press("ControlOrMeta+a");
    await page.getByRole("button", { name, exact: true }).click();
    if (isCancelled) {
      await expect(status(page)).toContainText("(2 of 3)");
      // The half-written one is there and has to go.
      await expect(surface(page).getByText("New words")).toHaveCount(2);
      await page.locator(name === "Expand" ? ".molat-stream-status-cancel" : "#cancel").click();
    }
    await waitUntilIdle(page);
    expect(await suggested()).toBe(count);
    const after = await surface(page).innerText();
    await surface(page).focus();
    await page.keyboard.press("Control+z");
    await expect.poll(suggested).toBe(0);
    await expect.poll(() => surface(page).innerText()).toBe(before);
    // The line asked to accept or reject what is gone now.
    await expect(status(page)).toHaveText("");
    await page.keyboard.press("Control+Shift+z");
    await expect.poll(suggested).toBe(count);
    await expect.poll(() => surface(page).innerText()).toBe(after);
  });
}

test("the toolbar's Undo takes away a suggestion that is the only thing to undo", async ({ page }) => {
  const undo = page.locator("#toolbar").getByRole("button", { name: "Undo", exact: true });
  await expect(undo).toBeDisabled();
  await notes(page).click();
  await page.getByRole("button", { name: "Rewrite", exact: true }).click();
  await waitUntilIdle(page);
  await undo.click();
  await expect(surface(page).locator("ins, del")).toHaveCount(0);
  await expect(undo).toBeDisabled();
  await page.locator("#toolbar").getByRole("button", { name: "Redo", exact: true }).click();
  await expect(surface(page).locator("del")).toHaveCount(1);
});

test("Turn into a list, from the keyboard: the button keeps the focus, and accepting puts the list in place of the paragraph", async ({ page }) => {
  await writeNotes(page);
  const button = page.getByRole("button", { name: "Turn into" });
  await button.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "List" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(button).toBeFocused();
  await expect(status(page)).toHaveText("Suggested. Accept or reject it in the panel.");
  await expect(notes(page)).toHaveText("My notes: Saved first. Merged later.");
  await page.getByRole("button", { name: "Accept suggestion" }).first().click();
  await expect(notes(page)).toHaveCount(0);
  await expect(surface(page).locator("li")).toHaveText(["My notes: Saved first.", "Merged later."]);
  await expect(page.getByRole("button", { name: "Accept suggestion" })).toHaveCount(0);
});

test("Turn into a table can be rejected, and says why when there is nothing to turn", async ({ page }) => {
  await writeNotes(page);
  const turnIntoTable = async () => {
    await page.getByRole("button", { name: "Turn into" }).click();
    await page.getByRole("menuitem", { name: "Table" }).click();
    await waitUntilIdle(page);
  };
  await turnIntoTable();
  await expect(surface(page).locator("table")).toContainText("Merged later.");
  await turnIntoTable();
  await expect(status(page)).toHaveText("This text already has a suggestion. Accept or reject it first.");
  await page.locator("#panel").getByRole("button", { name: "Reject", exact: true }).click();
  await expect(surface(page).locator("table")).toHaveCount(0);
  await expect(notes(page)).toHaveText("My notes: Saved first. Merged later.");
});

test("Draft from an outline writes a section for each point", async ({ page }) => {
  await page.getByRole("radio", { name: "An outline" }).check();
  await expect(page.getByRole("textbox", { name: "Brief" })).toBeHidden();
  await page.getByRole("textbox", { name: "Outline" }).fill("- Why it matters\n- How it works\n  - Saved first");
  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await expect(surface(page).locator("h2")).toHaveText(["Why it matters", "How it works"]);
  await expect(surface(page).locator("li")).toHaveText("Saved first");
  await expect(notes(page)).toHaveText("My notes:");
});

test("a file takes the document's place, one undo brings the earlier text back, and the same file opens again", async ({ page }) => {
  await writeNotes(page);
  await page.getByRole("radio", { name: "A document you have" }).check();
  const open = async (name: string, text: string) => {
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Choose a file…" }).click();
    await (await chooser).setFiles({ name, mimeType: "text/markdown", buffer: Buffer.from(text) });
  };
  const file = "# Plan <!-- b:title -->\n\nIn order to ship, test. <!-- b:p1 -->\n";
  await open("plan.md", file);
  await expect(status(page)).toHaveText("Opened plan.md. Undo brings your earlier text back.");
  await expect(surface(page).locator("[data-block-id]")).toHaveText(["Plan", "In order to ship, test."]);
  await expect(surface(page)).toBeFocused();
  await page.keyboard.press("Control+z");
  await expect(notes(page)).toHaveText("My notes: Saved first. Merged later.");
  for (let time = 0; time < 2; time++) {
    await open("plan.md", file);
    await expect(surface(page).locator("[data-block-id]")).toHaveText(["Plan", "In order to ship, test."]);
  }
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await waitUntilIdle(page);
  await expect(surface(page).locator("ins")).toHaveText("To");
  await open("picture.md", "\u0000\u0001");
  await expect(status(page)).toHaveText("This is not a text file.");
  await expect(surface(page).locator("h1")).toHaveText("Plan");
  await reload(page);
  await expect(surface(page).locator("h1")).toHaveText("Plan");
});

test("installed skills are there after a reload, on or off as they were, and follow into another tab", async ({ page, context, inputMode }) => {
  const install = async (target: Page, name: string) => {
    await target.getByRole("button", { name: /^Skills/ }).click();
    const popover = target.locator("#skills-popover");
    await popover.locator("#skills-builtin li", { hasText: name }).getByRole("button").click();
    await popover.getByRole("button", { name: "Install", exact: true }).click();
    return popover;
  };
  const popover = await install(page, "Plain English");
  await popover.getByRole("checkbox", { name: "Plain English" }).check();
  await page.keyboard.press("Escape");
  await install(page, "Academic");
  await reload(page);
  await expect(page.getByRole("button", { name: "Skills (1 on)" })).toBeVisible();
  await page.getByRole("button", { name: "Skills (1 on)" }).click();
  await expect(popover.getByRole("checkbox", { name: "Plain English" })).toBeChecked();
  await expect(popover.getByRole("checkbox", { name: "Academic" })).not.toBeChecked();

  const other = await context.newPage();
  await openWriter(other, inputMode);
  await expect(other.getByRole("button", { name: "Skills (1 on)" })).toBeVisible();
  await popover.getByRole("checkbox", { name: "Academic" }).check();
  await expect(other.getByRole("button", { name: "Skills (2 on)" })).toBeVisible();
  await popover.locator("li", { hasText: "Plain English" }).getByRole("button", { name: "Remove" }).click();
  await expect(other.getByRole("button", { name: "Skills (1 on)" })).toBeVisible();
  await reload(other);
  await other.getByRole("button", { name: "Skills (1 on)" }).click();
  await expect(other.locator("#skills-installed strong")).toHaveText(["Academic"]);
});
