import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

type PaneId = "a" | "b";

/** One pane of the demo: its editor, its own toolbar, and its blocks by id. */
function pane(page: Page, id: PaneId) {
  return {
    toolbar: page.locator(`section.pane:has(#pane-${id}) molat-toolbar`),
    block: (blockId: string): Locator => page.locator(`#pane-${id} [data-block-id="${blockId}"]`),
    /** Focuses the pane and selects a block's text from `from` to its end (a caret at the end by default), through its editor. */
    select: (blockId: string, from?: number) =>
      page.evaluate(
        ([id, blockId, from]) => {
          const editor = window.molatDemo[id];
          const find = (blocks: typeof editor.doc.blocks): (typeof blocks)[number] | undefined => {
            for (const block of blocks) {
              const found = block.id === blockId ? block : find(block.children ?? []);
              if (found) return found;
            }
            return undefined;
          };
          const end = (find(editor.doc.blocks)?.content ?? []).reduce((length, inline) => length + ("text" in inline ? inline.text.length : 1), 0);
          // The pane's own editor is headless: its <molat-editor> focuses the text box.
          (document.getElementById(`pane-${id}`) as HTMLElement & { view: { focus(): void } }).view.focus();
          editor.apply({
            ops: [],
            actor: editor.actor,
            addToHistory: false,
            selectionAfter: { kind: "text", anchor: { blockId, offset: from ?? end }, head: { blockId, offset: end } },
          });
        },
        [id, blockId, from] as const,
      ),
  };
}

test.beforeEach(async ({ page, inputMode: mode }) => {
  await page.goto(`/?input=${mode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

test("loads two editors on the real engine, each with a toolbar, a bubble menu and a slash menu", async ({ page }) => {
  for (const id of ["a", "b"] as const) {
    const { toolbar, block } = pane(page, id);
    await expect(page.locator(`#pane-${id} .molat-editor-surface`)).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "Bold" })).toBeVisible();
    await expect(block("title")).toHaveText("Welcome to Molat");
  }
  // The engine's own editor, one per pane, each with its own actor.
  expect(await page.evaluate(() => [window.molatDemo.a.actor.id, window.molatDemo.b.actor.id, "state" in window.molatDemo.a])).toEqual(["ana", "ben", true]);

  const a = pane(page, "a");
  await a.select("title", 0);
  await expect(page.getByRole("toolbar", { name: "Text formatting" })).toBeVisible();

  await a.select("start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await expect(page.getByRole("option", { name: "Heading 2" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("option", { name: "Heading 2" })).toBeHidden();
});

test("typing in one pane shows up in the other", async ({ page }) => {
  await pane(page, "a").select("start");
  await page.keyboard.type("hello from Ana");
  await expect(pane(page, "b").block("start")).toHaveText("Start writing here: hello from Ana");

  await pane(page, "b").select("title");
  await page.keyboard.type("!");
  await expect(pane(page, "a").block("title")).toHaveText("Welcome to Molat!");
});

test("bold from the toolbar in one pane shows up in the other", async ({ page }) => {
  const a = pane(page, "a");
  await a.select("title", 0);
  await a.toolbar.getByRole("button", { name: "Bold" }).click();
  await expect(a.block("title").locator("strong")).toHaveText("Welcome to Molat");
  await expect(pane(page, "b").block("title").locator("strong")).toHaveText("Welcome to Molat");
});

test("Quote from the toolbar in one pane shows up in the other, and toggles off", async ({ page }) => {
  const a = pane(page, "a");
  await a.select("start");
  const quote = a.toolbar.getByRole("button", { name: "Quote" });
  await quote.click();
  await expect(quote).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('#pane-a blockquote [data-block-id="start"]')).toHaveCount(1);
  await expect(page.locator('#pane-b blockquote [data-block-id="start"]')).toHaveCount(1);
  await quote.click();
  await expect(quote).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#pane-b blockquote")).toHaveCount(0);
});

test("a block chosen from the slash menu in one pane shows up in the other", async ({ page }) => {
  await expect(page.locator("#pane-b h2")).toHaveCount(0);
  await pane(page, "a").select("start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/h2");
  await expect(page.getByRole("option", { name: "Heading 2" })).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.type("Notes");
  await expect(page.locator("#pane-a h2")).toHaveText("Notes");
  await expect(page.locator("#pane-b h2")).toHaveText("Notes");
  // The query typed after "/" is gone from both panes.
  await expect(page.locator("#pane-b")).not.toContainText("/h2");
});

test("an image link typed in the slash menu's Image field is inserted, and an unsafe one is refused", async ({ page }) => {
  await pane(page, "a").select("start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/img");
  await expect(page.getByRole("option", { name: "Image" })).toBeVisible();
  await page.keyboard.press("Enter");
  const field = page.getByLabel("Paste an image link");
  await expect(field).toBeVisible();
  await field.fill("javascript:alert(1)");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "image link" })).toBeVisible();
  await expect(page.locator("#pane-a figure img")).toHaveCount(0);
  await field.fill("example.com/cat.png");
  await page.keyboard.press("Enter");
  await expect(page.locator("#pane-a figure img")).toHaveAttribute("src", "https://example.com/cat.png");
  await expect(page.locator("#pane-b figure img")).toHaveAttribute("src", "https://example.com/cat.png");
});

test("undo in a pane takes back only that pane's edits", async ({ page }) => {
  const a = pane(page, "a");
  const b = pane(page, "b");
  await a.select("start");
  await page.keyboard.type("A");
  await b.select("title");
  await page.keyboard.type("B");
  await expect(a.block("title")).toHaveText("Welcome to MolatB");

  await a.select("start");
  await page.keyboard.press("ControlOrMeta+z");
  for (const { block } of [a, b]) {
    await expect(block("start")).toHaveText("Start writing here: ");
    await expect(block("title")).toHaveText("Welcome to MolatB");
  }

  await b.select("title");
  await page.keyboard.press("ControlOrMeta+z");
  for (const { block } of [a, b]) await expect(block("title")).toHaveText("Welcome to Molat");
  // Ben's undo had nothing of Ana's to take back, and Ana's undone text stays undone.
  await expect(a.block("start")).toHaveText("Start writing here: ");
});
