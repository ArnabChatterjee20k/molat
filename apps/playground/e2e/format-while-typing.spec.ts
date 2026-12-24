// "**bold**", "---" and web addresses typed with a real keyboard, by one person and by two.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

/** Opens the playground with these blocks as the whole document. */
async function openWith(page: Page, inputMode: string, blocks: readonly Block[]): Promise<void> {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate((json) => {
    const editor = window.molatDemo.a;
    const blocks: Block[] = JSON.parse(json);
    const removed = editor.doc.blocks.map(({ id }) => ({ type: "remove_block" as const, blockId: id }));
    editor.apply({ ops: [...removed, ...blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block }))], actor: editor.actor, addToHistory: false });
  }, JSON.stringify(blocks));
}

const line = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const surface = (page: Page, pane = "a") => page.locator(`#pane-${pane} .molat-editor-surface`);
const block = (page: Page, id: string, pane = "a") => page.locator(`#pane-${pane} [data-block-id="${id}"]`);

test("signs, a divider and an address typed in one go, seen by both, and undone one at a time", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [line("p")]);
  await block(page, "p").click();
  await page.keyboard.type("A **bold** and *italic*, `code` and ~~old~~ word, 2 * 3 * 4.");
  for (const pane of ["a", "b"]) {
    await expect(block(page, "p", pane)).toHaveText("A bold and italic, code and old word, 2 * 3 * 4.");
    await expect(block(page, "p", pane).locator("strong")).toHaveText("bold");
    await expect(block(page, "p", pane).locator("em")).toHaveText("italic");
    await expect(block(page, "p", pane).locator("code")).toHaveText("code");
    await expect(block(page, "p", pane).locator("s")).toHaveText("old");
  }
  await page.keyboard.press("Enter");
  await page.keyboard.type("---");
  await expect(surface(page, "b").locator("hr")).toHaveCount(1);
  await page.keyboard.type("See https://molat.example/docs.");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Next");
  const link = surface(page, "b").locator("a");
  await expect(link).toHaveText("https://molat.example/docs");
  await expect(link).toHaveAttribute("href", "https://molat.example/docs");
  await expect(surface(page).locator("p").last()).toHaveText("Next");

  await page.keyboard.press("Enter");
  await page.keyboard.type("**x**");
  await expect(surface(page).locator("p").last().locator("strong")).toHaveText("x");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(surface(page).locator("p").last()).toHaveText("**x**");
  await page.keyboard.type("!");
  await expect(surface(page, "b").locator("p").last()).toHaveText("**x**!");
});

test("two people format in the same line at once", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [line("p", "one two")]);
  await block(page, "p").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" **ana");
  await block(page, "p", "b").click();
  await page.keyboard.press("Home");
  await page.keyboard.type("*ben* ");
  await block(page, "p").click();
  await page.keyboard.press("End");
  await page.keyboard.type("** end");
  for (const pane of ["a", "b"]) {
    await expect(block(page, "p", pane)).toHaveText("ben one two ana end");
    await expect(block(page, "p", pane).locator("em")).toHaveText("ben");
    await expect(block(page, "p", pane).locator("strong")).toHaveText("ana");
  }
});

test("signs around a word from an input method format it, and signs inside a composition stay", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [line("p")]);
  await block(page, "p").click();
  const ime = await page.context().newCDPSession(page);
  const compose = (text: string) => ime.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  await page.keyboard.type("**");
  await compose("に");
  await compose("日本");
  await ime.send("Input.insertText", { text: "日本" });
  await page.keyboard.type("** ");
  await expect(block(page, "p", "b").locator("strong")).toHaveText("日本");
  await compose("*a*");
  await expect(block(page, "p").locator("em")).toHaveCount(0);
  await ime.send("Input.insertText", { text: "*a*" });
  await page.keyboard.type(" _b_ c");
  await expect(block(page, "p", "b")).toHaveText("日本 *a* b c");
  await expect(block(page, "p", "b").locator("em")).toHaveText("b");
});

test("while suggesting, the formatted words are one's suggestion, and rejecting takes them away", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [line("p", "Before ")]);
  await block(page, "p").click();
  await page.keyboard.press("End");
  // A command the page runs before the editor has heard of the End key would put the caret back.
  await expect.poll(() => page.evaluate(() => window.molatDemo.a.selection)).toMatchObject({ head: { blockId: "p", offset: 7 } });
  await page.evaluate(() => void window.molatDemo.a.run("setSuggesting", { on: true }));
  await page.keyboard.type("_new_ `code`");
  await expect(block(page, "p", "b").locator("ins em, em ins")).toHaveText("new");
  await expect(block(page, "p", "b").locator("ins code, code ins")).toHaveText("code");
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const ids = new Set(editor.doc.blocks.flatMap((block) => (block.content ?? []).flatMap((inline) => (inline.marks ?? []).flatMap((mark) => (mark.attrs?.suggestion ? [String(mark.attrs.suggestion)] : [])))));
    editor.run("rejectSuggestions", { suggestions: [...ids] });
  });
  await expect(block(page, "p", "b")).toHaveText("Before");
});
