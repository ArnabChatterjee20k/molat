import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

type PaneId = "a" | "b";

const line = (page: Page, id: PaneId) => page.locator(`#pane-${id} [data-block-id="start"]`);
const chip = (page: Page, id: PaneId) => line(page, id).locator('[data-atom="mention"]');
const people = (page: Page) => page.locator(".molat-caret-menu-content:visible");

/** Focuses a pane and puts the caret in the last paragraph, at its end or at `offset`. */
async function placeCaret(page: Page, id: PaneId, offset?: number): Promise<void> {
  await page.evaluate(
    ([id, offset]) => {
      const editor = window.molatDemo[id];
      const content = editor.doc.blocks.find((block) => block.id === "start")!.content ?? [];
      const point = { blockId: "start", offset: offset ?? content.reduce((length, inline) => length + ("text" in inline ? inline.text.length : 1), 0) };
      (document.getElementById(`pane-${id}`) as HTMLElement & { view: { focus(): void } }).view.focus();
      editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: point, head: point } });
    },
    [id, offset] as const,
  );
}

test.beforeEach(async ({ page, inputMode: mode }) => {
  await page.goto(`/?input=${mode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

test("someone picked with the keyboard is a chip in both panes; Backspace takes it whole, and undo brings it back", async ({ page }) => {
  await placeCaret(page, "a");
  await page.keyboard.type("ask @be");
  await expect(people(page).getByRole("option", { name: /Ben Okafor/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(people(page)).toHaveCount(0);
  await expect(chip(page, "a")).toHaveText("@Ben Okafor");
  await expect(chip(page, "b")).toHaveText("@Ben Okafor");
  await page.keyboard.type("today");
  await expect(line(page, "b")).toHaveText("Start writing here: ask @Ben Okafor today");
  for (let i = 0; i < "today ".length; i++) await page.keyboard.press("Backspace");
  await expect(chip(page, "a")).toHaveCount(1);
  await page.keyboard.press("Backspace");
  await expect(chip(page, "a")).toHaveCount(0);
  await expect(line(page, "b")).toHaveText("Start writing here: ask");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(chip(page, "b")).toHaveText("@Ben Okafor");
});

test("one undo after picking someone brings the typed text back", async ({ page }) => {
  await placeCaret(page, "a");
  await page.keyboard.type("@jose");
  await expect(people(page).getByRole("option", { name: /José Martín/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(chip(page, "b")).toHaveText("@José Martín");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(line(page, "a")).toHaveText("Start writing here: @jose");
  await expect(line(page, "b")).toHaveText("Start writing here: @jose");
});

test("while people are being looked up, Enter after ordinary text still starts a new paragraph", async ({ page }) => {
  await page.evaluate(() => {
    document.querySelector<HTMLElement & { people: unknown }>("section.pane:has(#pane-a) molat-mention-menu")!.people = () => new Promise((resolve) => setTimeout(() => resolve([]), 100));
  });
  await placeCaret(page, "a");
  await page.keyboard.type("@Ada said hello", { delay: 60 });
  await page.keyboard.press("Enter");
  await page.keyboard.type("Thanks", { delay: 60 });
  await expect(line(page, "b")).toHaveText("Start writing here: @Ada said hello");
  await expect(line(page, "b").locator("xpath=following-sibling::*[1]")).toHaveText("Thanks");
});

test("Mention someone in the slash menu opens the same menu, and a click picks one", async ({ page }) => {
  await placeCaret(page, "a");
  await page.keyboard.type("/mention");
  await expect(page.getByRole("option", { name: "Mention someone" })).toBeVisible();
  await page.keyboard.press("Enter");
  await people(page).getByRole("option", { name: /Mei Lin/ }).click();
  await expect(chip(page, "b")).toHaveText("@Mei Lin");
  await page.keyboard.type("hi");
  await expect(line(page, "b")).toHaveText("Start writing here: @Mei Lin hi");
});

test("an address is left as typed", async ({ page }) => {
  await placeCaret(page, "a");
  await page.keyboard.type("me@ben");
  await page.waitForTimeout(200);
  await expect(people(page)).toHaveCount(0);
  await expect(line(page, "b")).toHaveText("Start writing here: me@ben");
});

test("two people edit the line at once, one of them offline and mentioning someone: both copies end up the same", async ({ page }) => {
  await page.getByRole("button", { name: "Go offline" }).click();
  await placeCaret(page, "a");
  await page.keyboard.type("@chi");
  await expect(people(page).getByRole("option", { name: /Chitra Nair/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(chip(page, "a")).toHaveText("@Chitra Nair");
  await placeCaret(page, "b", 0);
  await page.keyboard.type("Ben: ");
  await placeCaret(page, "b");
  await page.keyboard.type("done");
  await page.getByRole("button", { name: "Go online" }).click();
  await expect(chip(page, "b")).toHaveText("@Chitra Nair");
  await expect(line(page, "a")).toHaveText(/^Ben: Start writing here: (@Chitra Nair done|done@Chitra Nair)/);
  expect(await page.evaluate(() => JSON.stringify(window.molatDemo.a.doc) === JSON.stringify(window.molatDemo.b.doc))).toBe(true);
});

test("a mention's name has enough contrast in light and dark", async ({ page }) => {
  await placeCaret(page, "a");
  await page.keyboard.type("@ana");
  await expect(people(page).getByRole("option").first()).toBeVisible();
  await page.keyboard.press("Enter");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const ratio = await chip(page, "a").evaluate((element) => {
      const context = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d")!;
      // Paints what lies behind the text, from the page up to the chip.
      const layers: Element[] = [];
      for (let at: Element | null = element; at; at = at.parentElement) layers.unshift(at);
      const luminance = () => {
        const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((value) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      const paint = (color: string) => {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
      };
      paint("Canvas");
      for (const layer of layers) paint(getComputedStyle(layer).backgroundColor);
      const behind = luminance();
      paint(getComputedStyle(element).color);
      const text = luminance();
      return (Math.max(behind, text) + 0.05) / (Math.min(behind, text) + 0.05);
    });
    expect(ratio, colorScheme).toBeGreaterThan(4.5);
  }
});

test("on a phone the menu stays on screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await placeCaret(page, "a");
  await page.keyboard.type("some more words @");
  await expect(people(page).getByRole("option").first()).toBeVisible();
  const box = (await people(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
});
