// Callouts in the demo, in a real browser: written with the keyboard only, restyled and removed from their menu, and the same for both people.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

type Outline = string | { readonly [tone: string]: Outline[] };

/** The blocks added after the welcome text in Ben's editor, before its sample code: text, or a callout as its tone and what it holds. */
const written = (page: Page, pane: "a" | "b" = "b"): Promise<Outline[]> =>
  page.evaluate((pane) => {
    const outline = (block: Block): Outline =>
      block.type === "callout"
        ? { [String(block.attrs?.tone ?? "note")]: (block.children ?? []).map(outline) }
        : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");
    const blocks = window.molatDemo[pane].doc.blocks;
    const [from, to] = ["start", "code"].map((id) => blocks.findIndex((block) => block.id === id)) as [number, number];
    return [...blocks.slice(from + 1, to), ...blocks.slice(to + 1)].map(outline);
  }, pane);

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const end = { blockId: "start", offset: 20 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: end, head: end } });
  });
  await page.keyboard.press("Enter");
});

test("written with the keyboard: slash menu, style, and out again", async ({ page }) => {
  await page.keyboard.type("/callout");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Mind the gap");
  await expect.poll(() => written(page)).toEqual([{ note: ["Mind the gap"] }]);

  await page.keyboard.press("Alt+F10");
  const checked = page.getByRole("menuitemradio", { name: "Note" });
  await expect(checked).toHaveAttribute("aria-checked", "true");
  await page.keyboard.type("war");
  await expect(page.getByRole("menuitemradio", { name: "Warning" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(checked).toBeHidden();
  await page.keyboard.type("!");
  await expect.poll(() => written(page)).toEqual([{ warning: ["Mind the gap!"] }]);
  await expect(page.locator("#pane-b").getByRole("note", { name: "Warning" })).toContainText("Mind the gap!");

  // Enter on an empty last line leaves the callout.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("after");
  await expect.poll(() => written(page)).toEqual([{ warning: ["Mind the gap!"] }, "after"]);
  await expect(page.getByRole("button", { name: "Callout options" })).toHaveCount(0);
});

test("found by a style's name, it has that style", async ({ page }) => {
  await page.keyboard.type("/warning");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Mind the gap");
  await expect.poll(() => written(page)).toEqual([{ warning: ["Mind the gap"] }]);
});

test("restyled and removed with the pointer, one undo step each", async ({ page }) => {
  await page.locator("#pane-a [data-block-id=note-text]").click();
  const pane = page.locator("section.pane:has(#pane-a)");
  const note = page.locator("#pane-b [data-block-id=note]");
  const options = pane.getByRole("button", { name: "Callout options" });
  await options.click();
  await page.getByRole("menuitemradio", { name: "Caution" }).click();
  await expect(note).toHaveAttribute("data-callout-tone", "caution");
  await expect(page.getByRole("menuitemradio", { name: "Caution" })).toBeHidden();

  await options.click();
  await page.getByRole("menuitem", { name: "Remove callout, keep text" }).click();
  await expect(note).toHaveCount(0);
  await expect(page.locator("#pane-b [data-block-id=note-text]")).toContainText("This is a callout");
  await expect(options).toBeHidden();

  await page.keyboard.press("ControlOrMeta+z");
  await expect(note).toHaveAttribute("data-callout-tone", "caution");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(note).toHaveAttribute("data-callout-tone", "tip");
});

test("the options button sits inside the callout and covers none of its text, on a phone too", async ({ page }) => {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator("#pane-a [data-block-id=note-text]").click();
    const button = page.locator("section.pane:has(#pane-a)").getByRole("button", { name: "Callout options" });
    await expect(button).toBeVisible();
    await expect
      .poll(async () => {
        const [box, inner, text] = [await page.locator("#pane-a [data-block-id=note]").boundingBox(), await button.boundingBox(), await page.locator("#pane-a [data-block-id=note-text]").boundingBox()];
        return { isInside: inner!.x + inner!.width <= box!.x + box!.width && inner!.y >= box!.y, isClear: text!.x + text!.width <= inner!.x };
      })
      .toEqual({ isInside: true, isClear: true });
  }
});
