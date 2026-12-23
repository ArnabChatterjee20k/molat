// The toolbar over selected text, when Mod+A selects whole blocks because the document ends with something without text (#1192).
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const text = (id: string, words: string): Block => ({ id, type: "paragraph", content: [{ text: words }] });
const divider: Block = { id: "rule", type: "horizontal_rule" };
const image: Block = { id: "picture", type: "image", attrs: { src: pixel, alt: "A picture" } };

/** Opens the demo on these blocks alone. */
async function openWith(page: Page, inputMode: string, blocks: readonly Block[]): Promise<void> {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate((json) => {
    const editor = window.molatDemo.a;
    const old = editor.doc.blocks.map((block) => block.id);
    const added = (JSON.parse(json) as Block[]).map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block }));
    const replaced = editor.apply({ ops: [...added, ...old.map((blockId) => ({ type: "remove_block" as const, blockId }))], actor: editor.actor, addToHistory: false });
    if (!replaced.ok) throw new Error(replaced.error.message);
  }, JSON.stringify(blocks));
}

const toolbar = (page: Page) => page.locator(".molat-bubble-menu-content:visible");
const marks = (page: Page): Promise<(string[] | undefined)[]> =>
  page.evaluate(() => window.molatDemo.a.doc.blocks.map((block) => block.content?.flatMap((inline) => (inline.marks ?? []).map((mark) => mark.type))));

test("opens over everything selected with Mod+A, and its Bold and Link act on all the text", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [text("one", "One"), text("two", "Two"), divider]);
  await page.locator('#pane-a [data-block-id="one"]').click();
  await expect(toolbar(page)).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+a");
  await expect(toolbar(page)).toBeVisible();

  await toolbar(page).getByRole("button", { name: "Bold" }).click();
  await expect.poll(() => marks(page)).toEqual([["bold"], ["bold"], undefined]);

  await toolbar(page).getByRole("button", { name: "Link" }).click();
  await expect(toolbar(page)).toHaveCount(0);
  await page.keyboard.type("https://example.com");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await marks(page)).map((each) => each?.toSorted())).toEqual([["bold", "link"], ["bold", "link"], undefined]);
});

test("Alt+F10 goes into it after Mod+A, and Escape goes back to the text with everything still selected", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [text("one", "One"), text("two", "Two"), divider]);
  await page.locator('#pane-a [data-block-id="one"]').click();
  await page.keyboard.press("ControlOrMeta+a");
  await expect(toolbar(page)).toBeVisible();
  await page.keyboard.press("Alt+F10");
  await expect(toolbar(page).getByRole("button", { name: "Bold" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => marks(page)).toEqual([["bold"], ["bold"], undefined]);
  await page.keyboard.press("Escape");
  await expect(toolbar(page)).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Ana" })).toBeFocused();
  expect(await page.evaluate(() => window.molatDemo.a.selection)).toEqual({ kind: "blocks", blockIds: ["one", "two", "rule"] });
});

test("stays closed for an image alone, for blocks without text, and for table cells", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [text("one", "One"), image, divider]);
  const select = (blockIds: string[]) =>
    page.evaluate((blockIds) => {
      const editor = window.molatDemo.a;
      const selected = editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "blocks", blockIds } });
      if (!selected.ok) throw new Error(selected.error.message);
    }, blockIds);
  await page.locator('#pane-a [data-block-id="one"]').click();
  await select(["one", "picture"]);
  await expect(toolbar(page)).toBeVisible();
  await select(["picture"]);
  await expect(toolbar(page)).toHaveCount(0);
  await select(["one", "picture"]);
  await expect(toolbar(page)).toBeVisible();
  await select(["picture", "rule"]);
  await expect(toolbar(page)).toHaveCount(0);

  const cells = await page.evaluate(() => {
    const editor = window.molatDemo.a;
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: { blockId: "one", offset: 3 }, head: { blockId: "one", offset: 3 } } });
    editor.run("insertTable", { rows: 2, columns: 2 });
    editor.run("insertText", { text: "in a cell" });
    const rows = editor.doc.blocks.find((block) => block.type === "table")!.children!.filter((child) => child.type === "table_row");
    return rows[0]!.children!.map((cell) => cell.id);
  });
  await select(["one", "picture"]);
  await expect(toolbar(page)).toBeVisible();
  await select(cells);
  await expect(toolbar(page)).toHaveCount(0);
});
