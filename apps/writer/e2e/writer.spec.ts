import type { Locator, Page } from "@playwright/test";
import { expect, openWriter, test, waitUntilIdle } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode, browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
  await openWriter(page, inputMode);
});

const sections = ["Why we built offline sync", "How it works", "What you get", "Try it"];

test("the agent drafts from a brief while the user types in another block, and each keeps their own edits", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  await page.getByRole("button", { name: "Draft" }).click();

  // The first section is in the document while the agent is still writing.
  await expect(surface.locator("h2").first()).toBeVisible();
  expect(await page.evaluate(() => window.molatWriter.isBusy())).toBe(true);

  await surface.locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" buy milk");
  await waitUntilIdle(page);

  // Both survive, in place: the title, the agent's sections, then the user's notes.
  await expect(surface.locator("h2")).toHaveText(sections);
  await expect(surface.locator('[data-block-id="notes"]')).toHaveText("My notes: buy milk");
  const blocks = await surface.locator("[data-block-id]").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-block-id")));
  expect(blocks[0]).toBe("title");
  expect(blocks.at(-1)).toBe("notes");

  // Every change is attributed: the agent's with its model and run, the user's typing to the user.
  const actors = await page.evaluate(() => window.molatWriter.changes.filter((change) => change.docChanged).map((change) => change.actor));
  const agents = actors.filter((actor) => actor.kind === "agent");
  expect(agents.length).toBeGreaterThan(3);
  expect(new Set(agents.map((actor) => `${actor.id}/${actor.model}`))).toEqual(new Set(["molat-writer/demo-stub"]));
  expect(new Set(agents.map((actor) => actor.runId)).size).toBe(1);
  expect(actors.some((actor) => actor.kind === "user" && actor.id === "you")).toBe(true);

  // The user's undo takes back the user's typing only.
  for (let press = 0; press < 12; press++) await page.keyboard.press("Control+z");
  await expect(surface.locator('[data-block-id="notes"]')).toHaveText("My notes:");
  await expect(surface.locator("h2")).toHaveText(sections);
});

test("the primary buttons have room around their labels and keep their colour under the pointer", async ({ page }) => {
  for (const name of ["Draft", "Check", "Try it with the demo model"]) {
    const button = page.getByRole("button", { name, exact: true });
    await expect(button).toHaveCSS("padding-inline", "14px");
    expect((await button.boundingBox())!.height).toBe(32);
    await button.hover();
    const { alpha, lightness } = await button.evaluate((element) => {
      const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
      context.fillStyle = getComputedStyle(element).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
      return { alpha, lightness: (red! + green! + blue!) / 3 };
    });
    // Still the accent: opaque, and dark enough for the white label.
    expect(alpha, name).toBe(255);
    expect(lightness, name).toBeLessThan(160);
  }
});

test("Check suggests edits, the cards show reasons and alternatives, and accept, reject, accept all of a kind and undo work", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const card = page.locator(".molat-suggestion-card-content");
  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await expect(surface.locator("h2")).toHaveText(sections);

  await page.getByRole("button", { name: "Check", exact: true }).click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toContainText("6 suggestions");
  // Struck through in red, added in green.
  await expect(surface.locator("del")).toHaveCount(6);
  await expect(surface.locator("ins")).toHaveCount(6);
  await expect(surface.locator("del").first()).toHaveCSS("text-decoration-line", /line-through/);
  await expect(page.locator("molat-suggestions-panel")).toContainText("Suggestions (6)");
  // The panel counts the suggestions of each kind.
  const kinds = page.getByRole("list", { name: "By kind" });
  await expect(kinds).toContainText("Grammar (2)");

  // Hovering a suggestion opens its card: who, why, and other wordings.
  await surface.locator("ins", { hasText: /^use$/ }).hover();
  await expect(card).toBeVisible();
  await expect(card.locator(".molat-suggestion-kind")).toHaveText("Clearer");
  await expect(card.locator(".molat-suggestion-reason")).toHaveText("The plain word is easier to read.");
  await expect(card.getByRole("button", { name: /keep/ })).toBeVisible();
  await expect(card.getByRole("button", { name: /work from/ })).toBeVisible();

  // Accept one.
  await card.getByRole("button", { name: "Accept suggestion" }).click();
  await expect(surface.locator("ins")).toHaveCount(5);
  await expect(surface.locator('[data-block-id]', { hasText: "your editor has to use a local copy" })).toHaveCount(1);

  // Reject another: the original words are back.
  await surface.locator("ins", { hasText: /^near-instant$/ }).hover();
  await expect(card).toContainText("Stronger verb");
  await card.getByRole("button", { name: "Reject suggestion" }).click();
  await expect(surface.locator("ins")).toHaveCount(4);
  await expect(surface.locator('[data-block-id]', { hasText: "Merges are really fast" })).toHaveCount(1);

  // Accept every grammar fix in one step.
  await page.getByRole("button", { name: "Accept all grammar" }).click();
  await expect(surface.locator("ins")).toHaveCount(2);
  await expect(surface.locator('[data-block-id]', { hasText: "there are many teams" })).toHaveCount(1);
  await expect(surface.locator('[data-block-id]', { hasText: "Your changes are never lost" })).toHaveCount(1);
  await expect(kinds).not.toContainText("Grammar");

  // Undo takes back the accept-all as one step: both grammar suggestions are pending again.
  await page.keyboard.press("Control+z");
  await expect(surface.locator("ins")).toHaveCount(4);
  await expect(surface.locator("del", { hasText: "Your changes is never lost" })).toHaveCount(1);
  await expect(kinds).toContainText("Grammar (2)");

  // By keyboard: show the first suggestion from the panel, then accept it with Mod+Alt+Enter.
  await page.locator('molat-suggestions-panel [data-action="show"]').first().click();
  await page.keyboard.press("Control+Alt+Enter");
  await expect(surface.locator("ins")).toHaveCount(3);
  await expect(surface.locator('[data-block-id]', { hasText: "To keep writing on a plane" })).toHaveCount(1);
});

test("Accept all of a kind from the keyboard, then undo, brings that kind back and keeps the focus in the panel", async ({ page }) => {
  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await waitUntilIdle(page);
  const added = page.locator(".molat-editor-surface ins");
  await expect(added).toHaveCount(6);
  const acceptGrammar = page.getByRole("button", { name: "Accept all grammar" });
  await acceptGrammar.focus();
  await page.keyboard.press("Enter");
  await expect(added).toHaveCount(4);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(added).toHaveCount(6);
  await expect(acceptGrammar).toBeFocused();
});

test("Rewrite on the block with the caret suggests a replacement that the panel can reject", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);

  // A caret in one block and Rewrite: the block's words are struck and the new words follow.
  await surface.locator("[data-block-id]", { hasText: "Open any document" }).click();
  await page.getByRole("button", { name: "Rewrite" }).click();
  await waitUntilIdle(page);
  await expect(surface.locator("ins", { hasText: "Put simply," })).toHaveCount(1);
  await expect(surface.locator("del", { hasText: "Open any document" })).toHaveCount(1);
  await page.locator('molat-suggestions-panel [data-action="reject"]').first().click();
  await expect(surface.locator("ins")).toHaveCount(0);
  await expect(surface.locator("del")).toHaveCount(0);
});

test("a suggestion is rejected from the keyboard with Mod+Alt+Backspace", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await waitUntilIdle(page);
  await expect(surface.locator("ins")).toHaveCount(6);

  await page.locator('molat-suggestions-panel [data-action="show"]').first().click();
  await page.keyboard.press("Control+Alt+Backspace");
  await expect(surface.locator("ins")).toHaveCount(5);
  await expect(surface.locator("del")).toHaveCount(5);
  // Rejecting keeps the original words; the other five suggestions are still pending.
  await expect(page.locator("molat-suggestions-panel")).toContainText("Suggestions (5)");
});

/** A model like a real provider's: it ends with an abort error when the person cancels. */
async function useAbortingModel(page: Page): Promise<void> {
  await page.evaluate(() =>
    window.molatWriter.useModel({
      name: "abort-model",
      isDemo: false,
      async *run(task, signal) {
        yield task.kind === "check" ? "{" : task.kind === "draft" ? "## Started\n\nWords." : "Put simply, ";
        await new Promise<void>((_, reject) => {
          const fail = () => reject(new DOMException("The operation was aborted.", "AbortError"));
          if (signal?.aborted) fail();
          else signal?.addEventListener("abort", fail, { once: true });
        });
      },
    }),
  );
}

test("Cancel says Cancelled for Check, Rewrite and Draft even when the provider ends with an abort error", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  await useAbortingModel(page);

  await page.getByRole("button", { name: "Check", exact: true }).click();
  await expect.poll(() => page.evaluate(() => window.molatWriter.isBusy())).toBe(true);
  await page.locator("#cancel").click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toHaveText("Cancelled.");

  await surface.locator('[data-block-id="notes"]').click();
  await page.getByRole("button", { name: "Rewrite" }).click();
  await expect(surface.locator("ins", { hasText: "Put simply," })).toHaveCount(1);
  await page.locator("#cancel").click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toHaveText("Cancelled.");
  await expect(surface.locator("ins")).toHaveCount(0);
  await expect(surface.locator("del")).toHaveCount(0);

  await page.getByRole("button", { name: "Draft" }).click();
  await expect(surface.locator("h2", { hasText: "Started" })).toBeVisible();
  await page.locator(".molat-stream-status-cancel").click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toHaveText("Cancelled.");
  await expect(surface.locator("h2")).toHaveCount(0);
});

test("a Rewrite cancelled while it is writing leaves the block as it was", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=1500");
  const surface = page.locator(".molat-editor-surface");
  await surface.locator('[data-block-id="notes"]').click();
  await page.getByRole("button", { name: "Rewrite" }).click();
  await expect(surface.locator("ins", { hasText: "Put simply," })).toHaveCount(1);
  await expect(surface.locator("del", { hasText: "My notes:" })).toHaveCount(1);
  await page.locator("#cancel").click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toHaveText("Cancelled.");
  await expect(surface.locator("ins")).toHaveCount(0);
  await expect(surface.locator("del")).toHaveCount(0);
  await expect(surface.locator('[data-block-id="notes"]')).toHaveText("My notes:");
  await expect(page.locator("molat-suggestions-panel")).not.toContainText("Suggestions (1)");
});

test("the person typing after a replacement that is still growing keeps their words, and the new words stay together", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=1500");
  const surface = page.locator(".molat-editor-surface");
  await surface.locator('[data-block-id="notes"]').click();
  await page.getByRole("button", { name: "Rewrite" }).click();
  await expect(surface.locator("ins", { hasText: "Put simply," })).toHaveCount(1);
  await page.keyboard.press("End");
  await page.keyboard.type(" buy milk");
  await waitUntilIdle(page);
  await page.locator('molat-suggestions-panel [data-action="accept"]').first().click();
  await expect(surface.locator('[data-block-id="notes"]')).toHaveText("Put simply, my notes: buy milk");
});

test("an Escape that a menu already used does not cancel a running Rewrite; a plain Escape does", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=2500");
  const surface = page.locator(".molat-editor-surface");
  await surface.locator('[data-block-id="notes"]').click();
  await page.getByRole("button", { name: "Rewrite" }).click();
  await expect(surface.locator("ins", { hasText: "Put simply," })).toHaveCount(1);
  // Something in the editor (a menu, say) uses the Escape and says so.
  await page.evaluate(() => {
    const used = (event: KeyboardEvent) => event.key === "Escape" && event.preventDefault();
    (window as unknown as { usedEscape: typeof used }).usedEscape = used;
    document.querySelector<HTMLElement>(".molat-editor-surface")!.addEventListener("keydown", used);
  });
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => window.molatWriter.isBusy())).toBe(true);
  await page.evaluate(() => document.querySelector<HTMLElement>(".molat-editor-surface")!.removeEventListener("keydown", (window as unknown as { usedEscape: (event: KeyboardEvent) => void }).usedEscape));
  await page.keyboard.press("Escape");
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toHaveText("Cancelled.");
});

test("a Draft that fails partway can be removed with one button", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  await page.evaluate(() =>
    window.molatWriter.useModel({
      name: "flaky-model",
      isDemo: false,
      async *run() {
        yield "## Part one\n\nSome words.\n\n## Part two\n\nMore";
        await new Promise((resolve) => setTimeout(resolve, 150));
        throw new Error("provider down");
      },
    }),
  );
  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toContainText("provider down");
  await expect(page.locator("#status")).toContainText("still in the document");
  await expect(surface.locator("h2", { hasText: "Part one" })).toHaveCount(1);
  const remove = page.getByRole("button", { name: "Remove what the agent wrote" });
  await expect(remove).toBeVisible();
  await remove.click();
  await expect(surface.locator("h2")).toHaveCount(0);
  await expect(remove).toBeHidden();
  await expect(page.locator("#status")).toHaveText("Removed what the agent wrote. Undo brings it back.");
  await expect(surface.locator('[data-block-id="notes"]')).toHaveText("My notes:");
});

// ---- Writing skills

const skillsButton = (page: Page) => page.getByRole("button", { name: /^Skills/ });

async function installBuiltIn(page: Page, id: string, previewIncludes: string): Promise<void> {
  const popover = page.locator("#skills-popover");
  if (!(await popover.isVisible())) await skillsButton(page).click();
  await popover.locator(`[data-preview="${id}"]`).click();
  await expect(popover.locator("#skill-preview-text")).toContainText(previewIncludes);
  await popover.getByRole("button", { name: "Install" }).click();
  await popover.locator(`input[data-skill="${id}"]`).check();
}

test("installing Plain English from the built-in list changes the draft and the check, and the card names the skill", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const card = page.locator(".molat-suggestion-card-content");
  await skillsButton(page).click();
  // The whole skill is shown as text before it is installed.
  const popover = page.locator("#skills-popover");
  await popover.locator('[data-preview="plain-english"]').click();
  await expect(popover.locator("#skill-preview-text")).toContainText("Before: In order to utilize the feature");
  await expect(popover.locator("#skill-preview-text")).toContainText("## Don't");
  await popover.getByRole("button", { name: "Install" }).click();
  await expect(popover.locator("#skill-preview")).toBeHidden();
  await expect(popover.locator("#skills-installed")).toContainText("Plain English");
  await popover.locator('input[data-skill="plain-english"]').check();
  await expect(skillsButton(page)).toHaveText("Skills (1 on)");
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();

  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toContainText("Skills on: Plain English");
  await expect(surface).toContainText("In short: your work is saved on your device first");

  await page.getByRole("button", { name: "Check", exact: true }).click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toContainText("6 suggestions");
  await expect(surface.locator("ins", { hasText: /^quick$/ })).toHaveCount(1);
  await expect(surface.locator("ins", { hasText: /^near-instant$/ })).toHaveCount(0);
  await surface.locator("ins", { hasText: /^quick$/ }).hover();
  await expect(card).toBeVisible();
  await expect(card).toContainText("Plain English");
});

test("Academic gives different drafting and check results than Plain English, and its name is on the card", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const card = page.locator(".molat-suggestion-card-content");
  await installBuiltIn(page, "academic", "Qualify claims you cannot prove");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await expect(surface).toContainText("In summary, local-first persistence reduces data loss");
  await expect(surface).not.toContainText("In short: your work is saved");

  await page.getByRole("button", { name: "Check", exact: true }).click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toContainText("5 suggestions");
  await expect(surface.locator("ins", { hasText: /^rapid$/ })).toHaveCount(1);
  await expect(surface.locator("ins", { hasText: /^employ$/ })).toHaveCount(1);
  await expect(surface.locator("ins", { hasText: /^a substantial proportion of edits$/ })).toHaveCount(1);
  await expect(surface.locator("ins", { hasText: /^To$/ })).toHaveCount(0);
  await surface.locator("ins", { hasText: /^rapid$/ }).hover();
  await expect(card).toContainText("Academic");
});

test("a skill that is installed but off changes nothing", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const card = page.locator(".molat-suggestion-card-content");
  await skillsButton(page).click();
  const popover = page.locator("#skills-popover");
  await popover.locator('[data-preview="punchy-marketing"]').click();
  await popover.getByRole("button", { name: "Install" }).click();
  await expect(popover.locator('input[data-skill="punchy-marketing"]')).not.toBeChecked();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await expect(surface).not.toContainText("Offline-first. Zero lost work.");
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await waitUntilIdle(page);
  await expect(surface.locator("ins", { hasText: /^near-instant$/ })).toHaveCount(1);
  await surface.locator("ins", { hasText: /^near-instant$/ }).hover();
  await expect(card).toBeVisible();
  await expect(card).not.toContainText("Punchy marketing");
});

test("a skill from a local file is shown in full as text, then installed, turned on, and named on the card", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const card = page.locator(".molat-suggestion-card-content");
  await skillsButton(page).click();
  const popover = page.locator("#skills-popover");
  const file = `---\nname: Brand voice\ndescription: Warm and direct.\n---\n\n# Brand voice\n\nBe warm.\n<img src=x onerror="window.skillRan = true">\n<script>window.skillRan = true</script>\n`;
  await popover.locator("#skill-file").setInputFiles({ name: "brand-voice.md", mimeType: "text/markdown", buffer: Buffer.from(file) });
  // Rendered as text: the markup is visible as characters and nothing in it ran.
  await expect(popover.locator("#skill-preview-text")).toContainText('<img src=x onerror="window.skillRan = true">');
  await expect(popover.locator("#skill-preview-text")).toContainText("<script>window.skillRan = true</script>");
  await expect(popover.locator("#skill-preview img, #skill-preview script")).toHaveCount(0);
  await expect(popover.locator("#skill-preview-source")).toContainText("From a file");
  expect(await page.evaluate(() => (window as unknown as { skillRan?: boolean }).skillRan)).toBeUndefined();

  await popover.getByRole("button", { name: "Install" }).click();
  await popover.locator('input[data-skill="brand-voice"]').check();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await expect(surface).toContainText('Written to the "Brand voice" guide.');
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toContainText("Skills on: Brand voice");
  await surface.locator("ins", { hasText: /^use$/ }).hover();
  await expect(card).toContainText("Brand voice");
});

test("a dropped file is read like a chosen one, and files that are not skills are refused with a reason", async ({ page }) => {
  await skillsButton(page).click();
  const popover = page.locator("#skills-popover");
  const drop = (name: string, content: string) =>
    page.evaluate(
      ([fileName, text]) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([text!], fileName!, { type: "text/markdown" }));
        document.getElementById("skills-popover")!.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
      },
      [name, content],
    );
  await drop("notes.md", "Just some notes, no front matter.");
  await expect(popover.locator("#skills-message")).toContainText("must start with a --- block");
  await expect(popover.locator("#skill-preview")).toBeHidden();
  await expect(popover.locator("#skills-installed")).toContainText("No skills installed yet.");

  await popover.locator("#skill-file").setInputFiles({ name: "huge.md", mimeType: "text/markdown", buffer: Buffer.from("---\nname: Huge\n---\n" + "x".repeat(40_000)) });
  await expect(popover.locator("#skills-message")).toContainText("at most 32768");
  await expect(popover.locator("#skills-installed")).toContainText("No skills installed yet.");

  await drop("ok.md", "---\nname: Dropped\n---\nBe kind.\n");
  await expect(popover.locator("#skill-preview-title")).toHaveText("Dropped");
  // A file that is no skill closes the preview. Focus was on one of its buttons, and goes to the file button.
  for (const button of ["#skill-install", "#skill-preview-close"]) {
    await drop("ok.md", "---\nname: Dropped\n---\nBe kind.\n");
    await expect(popover.locator("#skill-preview-title")).toHaveText("Dropped");
    await popover.locator(button).focus();
    await drop("notes.md", "Just some notes, no front matter.");
    await expect(popover.locator("#skill-preview")).toBeHidden();
    await expect(popover.locator("#skill-file-button")).toBeFocused();
  }

  await drop("ok.md", "---\nname: Dropped\n---\nBe kind.\n");
  await expect(popover.locator("#skill-preview")).toBeVisible();
  await popover.getByRole("button", { name: "Cancel" }).click();
  await expect(popover.locator("#skill-preview")).toBeHidden();
  await expect(popover.locator("#skills-installed")).toContainText("No skills installed yet.");
});

test("the skills popover opens and closes from the keyboard without animation, and grows from its trigger with a pointer", async ({ page }) => {
  const popover = page.locator("#skills-popover");
  await skillsButton(page).focus();
  await page.keyboard.press("Enter");
  await expect(popover).toBeVisible();
  await expect(popover).not.toHaveClass(/is-pointer-open/);
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.closest("#skills-popover") !== null)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();

  await skillsButton(page).click();
  await expect(popover).toBeVisible();
  await expect(popover).toHaveClass(/is-pointer-open/);
});

test("the skills popover keeps focus in place from the keyboard: toggle twice, install, remove, cancel, Escape", async ({ page }) => {
  const popover = page.locator("#skills-popover");
  const box = (id: string) => popover.locator(`input[data-skill="${id}"]`);
  await skillsButton(page).focus();
  await page.keyboard.press("Enter");
  await expect(popover).toBeVisible();

  // Preview a built-in skill and install it, all from the keyboard.
  await popover.locator('[data-preview="plain-english"]').focus();
  await page.keyboard.press("Enter");
  await expect(popover.locator("#skill-preview")).toBeVisible();
  await popover.locator("#skill-install").focus();
  await page.keyboard.press("Enter");
  await expect(box("plain-english")).toBeFocused();

  // Space twice on the same checkbox: it stays focused and ends where it began.
  await page.keyboard.press("Space");
  await expect(box("plain-english")).toBeChecked();
  await expect(box("plain-english")).toBeFocused();
  await page.keyboard.press("Space");
  await expect(box("plain-english")).not.toBeChecked();
  await expect(box("plain-english")).toBeFocused();

  // Cancel in a preview gives focus back to the Preview button that opened it.
  await popover.locator('[data-preview="academic"]').focus();
  await page.keyboard.press("Enter");
  await popover.locator("#skill-preview-close").focus();
  await page.keyboard.press("Enter");
  await expect(popover.locator('[data-preview="academic"]')).toBeFocused();

  // Install a second skill, then Remove the first: focus goes to the next skill's checkbox, then to the file button.
  await page.keyboard.press("Enter");
  await popover.locator("#skill-install").focus();
  await page.keyboard.press("Enter");
  await expect(box("academic")).toBeFocused();
  await popover.locator('[data-remove="plain-english"]').focus();
  await page.keyboard.press("Enter");
  await expect(box("plain-english")).toHaveCount(0);
  await expect(box("academic")).toBeFocused();
  await popover.locator('[data-remove="academic"]').focus();
  await page.keyboard.press("Enter");
  await expect(popover.locator("#skill-file-button")).toBeFocused();

  // Escape closes the popover and focus is back on the Skills button.
  await page.keyboard.press("Escape");
  await expect(popover).toBeHidden();
  await expect(skillsButton(page)).toBeFocused();
});

test("Remove what the agent wrote, pressed from the keyboard, leaves focus in the editor", async ({ page }) => {
  await page.evaluate(() =>
    window.molatWriter.useModel({
      name: "flaky-model",
      isDemo: false,
      async *run() {
        yield "## Part one\n\nSome words.\n\n## Part two\n\nMore";
        await new Promise((resolve) => setTimeout(resolve, 150));
        throw new Error("provider down");
      },
    }),
  );
  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  const remove = page.getByRole("button", { name: "Remove what the agent wrote" });
  await remove.focus();
  await page.keyboard.press("Enter");
  await expect(remove).toBeHidden();
  expect(await page.evaluate(() => document.activeElement?.closest("molat-editor") !== null)).toBe(true);
});

// ---- Slice 3: intro and Try it, a voice learned from a sample, and install from a web address.

const focusedLabel = (page: Page) => page.evaluate(() => (document.activeElement === document.body ? "BODY" : (document.activeElement?.id || document.activeElement?.tagName || "none")));

const voiceSample = Array.from({ length: 8 }, () => "We tend the garden. The garden is tiny. Come see it.").join(" ");

test("the intro says what the demo shows, and Try it drafts with the demo model from the keyboard without losing focus", async ({ page }) => {
  const intro = page.locator(".intro");
  await expect(intro).toContainText("agent as a co-author");
  await expect(intro).toContainText("Every edit attributed");
  await expect(intro).toContainText("accept or reject");
  await expect(intro).toContainText("Undo per actor");
  await expect(intro).toContainText("No API key needed");

  const tryIt = page.locator("#try-it");
  await tryIt.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".molat-editor-surface h2").first()).toBeVisible();
  expect(await page.evaluate(() => window.molatWriter.isBusy())).toBe(true);
  // Never the page body while the agent works, and a second press during the run does nothing.
  expect(await focusedLabel(page)).toBe("try-it");
  await page.keyboard.press("Enter");
  await waitUntilIdle(page);
  expect(await focusedLabel(page)).toBe("try-it");
  await expect(page.locator(".molat-editor-surface h2")).toHaveText(sections);
  const models = await page.evaluate(() => window.molatWriter.changes.filter((change) => change.actor.kind === "agent").map((change) => change.actor.model));
  expect(new Set(models)).toEqual(new Set(["demo-stub"]));
});

test("a brand voice is learned from pasted text, read in full, installed from the keyboard, and changes the draft", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const popover = page.locator("#skills-popover");
  await skillsButton(page).focus();
  await page.keyboard.press("Enter");
  await expect(popover).toBeVisible();

  // Too short a sample is refused with a reason, and focus stays on the button that was pressed.
  await popover.locator("#skill-sample").fill("Only a few words.");
  await popover.locator("#sample-build").focus();
  await page.keyboard.press("Enter");
  await expect(popover.locator("#skills-message")).toContainText("at least 30 words");
  await expect(popover.locator("#skill-preview")).toBeHidden();
  expect(await focusedLabel(page)).toBe("sample-build");

  await popover.locator("#skill-sample").fill(voiceSample);
  await popover.locator("#sample-build").focus();
  await page.keyboard.press("Enter");
  await expect(popover.locator("#skill-preview")).toBeVisible();
  await expect(popover.locator("#skill-preview-source")).toContainText("Learned from your sample");
  await expect(popover.locator("#skill-preview-text")).toContainText("Aim for about 4 words per sentence.");
  await expect(popover.locator("#skill-preview-text")).toContainText("Prefer these words: garden.");
  await expect(popover.locator("#sample-build")).toHaveText("Build skill");
  expect(await focusedLabel(page)).toBe("sample-build");

  // Cancel gives focus back to the button that made the preview.
  await popover.locator("#skill-preview-close").focus();
  await page.keyboard.press("Enter");
  await expect(popover.locator("#sample-build")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(popover.locator("#skill-preview")).toBeVisible();

  await popover.locator("#skill-install").focus();
  await page.keyboard.press("Enter");
  const box = popover.locator('input[data-skill="brand-voice-from-your-sample"]');
  await expect(box).toBeFocused();
  await page.keyboard.press("Space");
  await expect(box).toBeChecked();
  await expect(box).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(skillsButton(page)).toBeFocused();

  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await expect(surface).toContainText('Written to the "Brand voice (from your sample)" guide. Sentences stay near 4 words, favouring garden.');
  await page.getByRole("button", { name: "Check", exact: true }).click();
  await waitUntilIdle(page);
  await surface.locator("ins", { hasText: /^use$/ }).hover();
  await expect(page.locator(".molat-suggestion-card-content")).toContainText("Brand voice (from your sample)");
});

test("a sample file fills the sample box, and a file that is too large is refused", async ({ page }) => {
  const popover = page.locator("#skills-popover");
  await skillsButton(page).focus();
  await page.keyboard.press("Enter");
  await popover.locator("#sample-file").setInputFiles({ name: "voice.txt", mimeType: "text/plain", buffer: Buffer.from(voiceSample) });
  await expect(popover.locator("#skill-sample")).toHaveValue(voiceSample);
  await expect(popover.locator("#skills-message")).toContainText("Loaded voice.txt");
  await popover.locator("#sample-file").setInputFiles({ name: "huge.txt", mimeType: "text/plain", buffer: Buffer.from("word ".repeat(30_000)) });
  await expect(popover.locator("#skills-message")).toContainText("at most 32768");
  await expect(popover.locator("#skill-sample")).toHaveValue(voiceSample);
  await popover.locator("#sample-file-button").focus();
  await page.keyboard.press("Escape");
  await expect(skillsButton(page)).toBeFocused();
});

test("a skill is installed from a GitHub address through the raw host, read in full first, all from the keyboard", async ({ page }) => {
  const requested: string[] = [];
  const skillFile = "---\nname: Remote voice\ndescription: From GitHub.\n---\nBe warm.\n<script>window.skillRan = true</script>\n";
  await page.route("https://raw.githubusercontent.com/**", (route) => {
    requested.push(route.request().url());
    return route.fulfill({ status: 200, contentType: "text/plain; charset=utf-8", headers: { "access-control-allow-origin": "*" }, body: skillFile });
  });
  const popover = page.locator("#skills-popover");
  await skillsButton(page).focus();
  await page.keyboard.press("Enter");
  await popover.locator("#skill-url").focus();
  await page.keyboard.type("https://github.com/acme/voice");
  await page.keyboard.press("Enter");
  await expect(popover.locator("#skill-preview")).toBeVisible();
  expect(requested).toEqual(["https://raw.githubusercontent.com/acme/voice/HEAD/SKILL.md"]);
  await expect(popover.locator("#skill-preview-source")).toContainText("From https://raw.githubusercontent.com/acme/voice/HEAD/SKILL.md");
  await expect(popover.locator("#skill-preview-text")).toContainText("<script>window.skillRan = true</script>");
  expect(await page.evaluate(() => (window as unknown as { skillRan?: boolean }).skillRan)).toBeUndefined();
  // Focus stayed in the address box, and Cancel leaves it on the button that read the address.
  expect(await focusedLabel(page)).toBe("skill-url");
  await popover.locator("#skill-preview-close").focus();
  await page.keyboard.press("Enter");
  await expect(popover.locator("#skill-url-button")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(popover.locator("#skill-preview")).toBeVisible();
  await popover.locator("#skill-install").focus();
  await page.keyboard.press("Enter");
  await expect(popover.locator('input[data-skill="remote-voice"]')).toBeFocused();
});

test("addresses that are refused, blocked, redirected, too big or not text fail with a message and leave focus where it was", async ({ page }) => {
  const popover = page.locator("#skills-popover");
  await page.route("https://example.com/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const cors = { "access-control-allow-origin": "*" };
    if (path === "/blocked.md") return route.abort("failed");
    if (path === "/moved.md") return route.fulfill({ status: 302, headers: { ...cors, location: "https://example.com/real.md" } });
    if (path === "/big.md") return route.fulfill({ status: 200, contentType: "text/plain", headers: cors, body: "---\nname: Big\n---\n" + "x".repeat(40_000) });
    if (path === "/data.json") return route.fulfill({ status: 200, contentType: "application/json", headers: cors, body: "{}" });
    if (path === "/missing.md") return route.fulfill({ status: 404, contentType: "text/plain", headers: cors, body: "no" });
    return route.fulfill({ status: 200, contentType: "text/plain", headers: cors, body: "Just notes." });
  });
  await skillsButton(page).focus();
  await page.keyboard.press("Enter");
  const field = popover.locator("#skill-url");
  const message = popover.locator("#skills-message");
  const tryAddress = async (address: string, expected: string) => {
    await field.fill(address);
    await field.focus();
    await page.keyboard.press("Enter");
    await expect(message).toContainText(expected);
    await expect(popover.locator("#skill-preview")).toBeHidden();
    expect(await focusedLabel(page)).toBe("skill-url");
  };
  await tryAddress("http://example.com/a.md", "Only https");
  await tryAddress("https://user:pw@example.com/a.md", "name or password");
  await tryAddress("https://127.0.0.1/a.md", "not numbers or local names");
  await tryAddress("https://example.com/blocked.md", "do not let other pages read");
  await tryAddress("https://example.com/moved.md", "do not let other pages read");
  await tryAddress("https://example.com/big.md", "at most 32768");
  await tryAddress("https://example.com/data.json", "does not point to a text file");
  await tryAddress("https://example.com/missing.md", "answered 404");
  await tryAddress("https://example.com/notes.md", "must start with a --- block");
  await expect(popover.locator("#skills-installed")).toContainText("No skills installed yet.");
});

// ---- #533: focus never falls to the page body.

test("a failed Read it or Build skill, while focus is inside the open preview, gives focus to the button that started it", async ({ page }) => {
  const popover = page.locator("#skills-popover");
  const good = "---\nname: Remote voice\n---\nBe warm.\n";
  await page.route("https://example.com/**", async (route) => {
    const cors = { "access-control-allow-origin": "*" };
    if (new URL(route.request().url()).pathname === "/slow.md") {
      await new Promise((resolve) => setTimeout(resolve, 700));
      return route.abort("failed");
    }
    return route.fulfill({ status: 200, contentType: "text/plain", headers: cors, body: good });
  });
  await skillsButton(page).focus();
  await page.keyboard.press("Enter");

  // Read it: a preview is open, focus is on its Install button, and the next read fails.
  await popover.locator("#skill-url").fill("https://example.com/good.md");
  await popover.locator("#skill-url").focus();
  await page.keyboard.press("Enter");
  await expect(popover.locator("#skill-preview")).toBeVisible();
  await popover.locator("#skill-url").fill("https://example.com/slow.md");
  await popover.locator("#skill-url-button").focus();
  await page.keyboard.press("Enter");
  await popover.locator("#skill-install").focus();
  await expect(popover.locator("#skills-message")).toContainText("do not let other pages read");
  await expect(popover.locator("#skill-preview")).toBeHidden();
  await expect(popover.locator("#skill-url-button")).toBeFocused();

  // Build skill: the same with a model that fails after a pause.
  await popover.locator("#skill-sample").fill(voiceSample);
  await popover.locator("#sample-build").focus();
  await page.keyboard.press("Enter");
  await expect(popover.locator("#skill-preview")).toBeVisible();
  await page.evaluate(() =>
    window.molatWriter.useModel({
      name: "slow-failure",
      isDemo: false,
      async *run() {
        await new Promise((resolve) => setTimeout(resolve, 600));
        throw new Error("provider down");
      },
    }),
  );
  await popover.locator("#sample-build").focus();
  await page.keyboard.press("Enter");
  await popover.locator("#skill-preview-close").focus();
  await expect(popover.locator("#skills-message")).toContainText("could not write a skill");
  await expect(popover.locator("#skill-preview")).toBeHidden();
  await expect(popover.locator("#sample-build")).toBeFocused();
});

test("Draft, Check and Rewrite stay enabled while the agent works: focus stays on them and a repeat press does nothing", async ({ page, inputMode }) => {
  await openWriter(page, inputMode, "&stubDelay=40");
  const surface = page.locator(".molat-editor-surface");
  const runCount = () => page.evaluate(() => new Set(window.molatWriter.changes.filter((change) => change.actor.kind === "agent").map((change) => change.actor.runId)).size);

  // Draft, from the keyboard.
  await page.locator("#draft").focus();
  await page.keyboard.press("Enter");
  await expect(surface.locator("h2").first()).toBeVisible();
  expect(await page.evaluate(() => window.molatWriter.isBusy())).toBe(true);
  await expect(page.locator("#draft")).toHaveAttribute("aria-busy", "true");
  await expect(page.locator("#draft")).toBeEnabled();
  expect(await focusedLabel(page)).toBe("draft");
  await page.keyboard.press("Enter");
  await page.locator("#check").focus();
  await page.keyboard.press("Enter");
  expect(await focusedLabel(page)).toBe("check");
  await waitUntilIdle(page);
  expect(await runCount()).toBe(1);
  await expect(page.locator("#draft")).not.toHaveAttribute("aria-busy", /.*/);
  await expect(surface.locator("del")).toHaveCount(0);

  // Check.
  await page.locator("#check").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#status")).toContainText("Checking");
  await expect(page.locator("#check")).toHaveAttribute("aria-busy", "true");
  expect(await focusedLabel(page)).toBe("check");
  await page.keyboard.press("Enter");
  await waitUntilIdle(page);
  expect(await focusedLabel(page)).toBe("check");
  await expect(page.locator("#status")).toContainText("6 suggestions");

  // Rewrite, then Cancel from the keyboard: focus goes to the text, not the page.
  await page.evaluate(() =>
    window.molatWriter.useModel({
      name: "slow-model",
      isDemo: false,
      async *run() {
        yield "Slowly";
        await new Promise((resolve) => setTimeout(resolve, 1500));
        yield " written.";
      },
    }),
  );
  await surface.locator('[data-block-id="notes"]').click();
  await page.locator("#cmd-rewrite").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#cancel")).toBeVisible();
  expect(await focusedLabel(page)).toBe("cmd-rewrite");
  await page.keyboard.press("Enter");
  await page.locator("#cancel").focus();
  await page.keyboard.press("Enter");
  await waitUntilIdle(page);
  expect(await focusedLabel(page)).not.toBe("BODY");
  await expect(page.locator("#cancel")).toBeHidden();
});

for (const [command, status] of [["rewrite", "Rewriting…"], ["shorten", "Shortening…"], ["expand", "Expanding…"], ["continue", "Continuing…"]] as const) {
  test(`pressing the ${command} button again while it is writing changes nothing`, async ({ page, inputMode }) => {
    await openWriter(page, inputMode);
    await page.evaluate(() => {
      const counted = window as unknown as { modelRuns: number };
      counted.modelRuns = 0;
      window.molatWriter.useModel({
        name: "slow-model",
        isDemo: false,
        async *run() {
          counted.modelRuns++;
          yield "Slowly";
          await new Promise((resolve) => setTimeout(resolve, 1500));
          yield " written.";
        },
      });
    });
    await page.locator('.molat-editor-surface [data-block-id="notes"]').click();
    await page.locator(`#cmd-${command}`).focus();
    for (let press = 0; press < 3; press++) await page.keyboard.press("Enter");
    // Without the guard a second Rewrite finds the first one's suggestion and says so here; a second Expand starts writing.
    expect(await page.locator("#status").textContent()).toBe(status);
    expect(await page.evaluate(() => window.molatWriter.isBusy())).toBe(true);
    await waitUntilIdle(page);
    expect(await page.evaluate(() => (window as unknown as { modelRuns: number }).modelRuns)).toBe(1);
  });
}

/** Double-clicks the first word of a block, as a person selects it. */
async function selectFirstWord(page: Page, block: Locator): Promise<void> {
  await block.scrollIntoViewIfNeeded();
  const box = (await block.boundingBox())!;
  await page.mouse.dblclick(box.x + 10, box.y + box.height / 2);
  await expect.poll(() => page.evaluate(() => getSelection()?.isCollapsed)).toBe(false);
}

test("Ctrl+K and the Link button open the link popover, and the typed address goes in it, not in the text", async ({ page }) => {
  const block = page.locator(`.molat-editor-surface [data-block-id="notes"]`);
  const field = page.getByRole("textbox", { name: "Link address" });
  await selectFirstWord(page, block);
  await page.keyboard.press("Control+k");
  await expect(field).toBeFocused();
  // Nothing to open yet.
  await expect(page.getByRole("link", { name: "Open link" })).toBeHidden();
  await page.keyboard.type("example.com");
  await page.keyboard.press("Enter");
  await expect(block).toHaveText("My notes:");
  await expect(block.locator("a")).toHaveText("My");
  await expect(block.locator("a")).toHaveAttribute("href", "https://example.com");
  await expect(page.locator(".molat-editor-surface")).toBeFocused();

  await selectFirstWord(page, block);
  await page.getByRole("button", { name: "Link", exact: true }).click();
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("https://example.com");
  await page.getByRole("button", { name: "Remove link" }).click();
  await expect(block.locator("a")).toHaveCount(0);
  await expect(block).toHaveText("My notes:");
});

test("a table can be changed after it is inserted", async ({ page }) => {
  const rows = page.locator(".molat-editor-surface tr");
  await page.locator(`.molat-editor-surface [data-block-id="notes"]`).click();
  await page.keyboard.press("End");
  await page.getByRole("button", { name: "Insert table" }).click();
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(3);
  await page.getByRole("button", { name: "Table options" }).click();
  await page.getByRole("menuitem", { name: "Insert row below" }).click();
  await expect(rows).toHaveCount(4);
});
