import { expect, test, type Page } from "@playwright/test";

// Two windows on one origin: the audience deck (present.html) and the presenter view (presenter.html).
async function openPages(context: import("@playwright/test").BrowserContext): Promise<{ deck: Page; presenter: Page }> {
  const deck = await context.newPage();
  await deck.goto("/present.html");
  await deck.waitForFunction(() => !!window.molatPresent);
  const presenter = await context.newPage();
  await presenter.goto("/presenter.html");
  await presenter.waitForFunction(() => !!window.molatPresenter);
  return { deck, presenter };
}

const deckLabel = (deck: Page) => deck.locator(".molat-slide").getAttribute("aria-label");
const position = (presenter: Page) => presenter.locator(".molat-presenter-position");
const audience = (presenter: Page) => presenter.locator(".molat-presenter-audience");

test("the presenter view follows the deck, and moving there moves the deck", async ({ context }) => {
  const { deck, presenter } = await openPages(context);
  await expect(audience(presenter)).toHaveText("Audience screen: not presenting");
  await expect(position(presenter)).toHaveText("Slide 1 of 5: Molat");
  await expect(presenter.locator(".molat-presenter-notes-body")).toHaveText("Welcome everyone. Introduce the editor in one sentence.");
  await expect(presenter.locator(".molat-presenter-next-slide h1")).toHaveText("Plan");

  await deck.getByRole("button", { name: "Present" }).click();
  await expect(deck.locator(".molat-slide")).toBeVisible();
  await expect(audience(presenter)).toHaveText("Audience screen: presenting");
  // Notes are for the speaker only.
  await expect(deck.locator(".molat-slide-body")).toHaveText("MolatA rich-text editor you can present from.");

  // Presenter → deck.
  await presenter.keyboard.press("ArrowRight");
  await expect(position(presenter)).toHaveText("Slide 2 of 5: Plan");
  await expect.poll(() => deckLabel(deck)).toBe("Slide 2 of 5: Plan");
  await presenter.getByRole("button", { name: "Next" }).click();
  await expect.poll(() => deckLabel(deck)).toBe("Slide 3 of 5");

  // Deck → presenter.
  await deck.bringToFront();
  await deck.keyboard.press("ArrowLeft");
  await expect(position(presenter)).toHaveText("Slide 2 of 5: Plan");
  await deck.keyboard.press("End");
  await expect(position(presenter)).toHaveText("Slide 5 of 5: A long slide");
  await expect(presenter.locator(".molat-presenter-next-slide .molat-presenter-empty")).toHaveText("End of the deck");
  await expect(presenter.locator(".molat-presenter-notes .molat-presenter-empty")).toHaveText("No notes for this slide");

  await deck.keyboard.press("Escape");
  await expect(audience(presenter)).toHaveText("Audience screen: not presenting");
});

test("the timer starts when the deck opens, and nothing animates on a key", async ({ context }) => {
  const { deck, presenter } = await openPages(context);
  await expect(presenter.getByRole("button", { name: "Start" })).toBeVisible();
  await deck.getByRole("button", { name: "Present" }).click();
  await expect(presenter.getByRole("button", { name: "Pause" })).toBeVisible();
  await presenter.keyboard.press("ArrowRight");
  await expect(position(presenter)).toHaveText("Slide 2 of 5: Plan");
  expect(await presenter.evaluate(() => document.getAnimations().length)).toBe(0);
  await presenter.getByRole("button", { name: "Pause" }).click();
  await expect(presenter.getByRole("button", { name: "Resume" })).toBeVisible();
});

test("the presenter frames are 16:9", async ({ context }) => {
  const { presenter } = await openPages(context);
  for (const selector of [".molat-presenter-current-slide .molat-slide", ".molat-presenter-next-slide .molat-slide"]) {
    const box = (await presenter.locator(selector).boundingBox())!;
    expect(box.width / box.height, selector).toBeCloseTo(16 / 9, 1);
  }
});

test("slides are readable in the light theme, and show charts", async ({ context }) => {
  const { presenter } = await openPages(context);
  await presenter.evaluate(() => {
    window.molatPresenter.element.setAttribute("theme", "light");
    window.molatPresenter.editor.apply({
      ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "chart", type: "chart", attrs: { spec: { version: 1, type: "column", x: "Region", y: ["Sales"] }, csv: "Region,Sales\nNorth,120\nSouth,80\n" } } }],
      actor: { kind: "agent", id: "e2e" },
    });
  });
  const current = presenter.locator(".molat-presenter-current-slide .molat-slide");
  await expect(current).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(current.locator("h1")).toHaveCSS("color", "rgb(28, 28, 30)");
  await expect(current.locator("molat-chart svg")).toBeVisible();
});
