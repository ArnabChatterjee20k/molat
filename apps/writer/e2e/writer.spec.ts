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

test("Check suggests edits, the cards show reasons and alternatives, and accept, reject, accept all of a kind and undo work", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const card = page.locator(".molat-suggestion-card-content");
  await page.getByRole("button", { name: "Draft" }).click();
  await waitUntilIdle(page);
  await expect(surface.locator("h2")).toHaveText(sections);

  await page.getByRole("button", { name: "Check" }).click();
  await waitUntilIdle(page);
  await expect(page.locator("#status")).toContainText("6 suggestions");
  // Struck through in red, added in green.
  await expect(surface.locator("del")).toHaveCount(6);
  await expect(surface.locator("ins")).toHaveCount(6);
  await expect(surface.locator("del").first()).toHaveCSS("text-decoration-line", /line-through/);
  await expect(page.locator("molat-suggestions-panel")).toContainText("Suggestions (6)");
  // The suggestions are grouped by kind in the side panel.
  await expect(page.locator("#kinds")).toContainText("Grammar (2)");

  // Hovering a suggestion opens its card: who, why, and other wordings.
  await surface.locator("ins", { hasText: /^use$/ }).hover();
  await expect(card).toBeVisible();
  await expect(card).toContainText("Clearer: The plain word is easier to read.");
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
  await expect(page.locator("#kinds")).not.toContainText("Grammar");

  // Undo takes back the accept-all as one step: both grammar suggestions are pending again.
  await page.evaluate(() => document.querySelector<HTMLElement>(".molat-editor-surface")!.focus());
  await page.keyboard.press("Control+z");
  await expect(surface.locator("ins")).toHaveCount(4);
  await expect(surface.locator("del", { hasText: "Your changes is never lost" })).toHaveCount(1);
  await expect(page.locator("#kinds")).toContainText("Grammar (2)");

  // By keyboard: show the first suggestion from the panel, then accept it with Mod+Alt+Enter.
  await page.locator('molat-suggestions-panel [data-action="show"]').first().click();
  await page.keyboard.press("Control+Alt+Enter");
  await expect(surface.locator("ins")).toHaveCount(3);
  await expect(surface.locator('[data-block-id]', { hasText: "To keep writing on a plane" })).toHaveCount(1);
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
