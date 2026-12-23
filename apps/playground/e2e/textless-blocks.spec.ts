// Blocks without text (an image, a divider, a table of contents) next to the caret or at either end of the document:
// the browser can't keep a caret or a selection there by itself.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const textless = {
  image: { id: "x", type: "image", attrs: { src: pixel, alt: "A picture" } },
  divider: { id: "x", type: "horizontal_rule" },
  "table of contents": { id: "x", type: "table_of_contents" },
} satisfies Record<string, Block>;
const kinds = Object.keys(textless) as (keyof typeof textless)[];

test.skip(({ browserName }) => browserName !== "chromium", "Only Chromium lets tests read the system clipboard");
test.beforeEach(({ context }) => context.grantPermissions(["clipboard-read", "clipboard-write"]));

/** Opens the demo on these blocks alone. */
async function openWith(page: Page, inputMode: string, blocks: readonly Block[]): Promise<void> {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate((json) => {
    const blocks = JSON.parse(json) as Block[];
    const editor = window.molatDemo.a;
    const old = editor.doc.blocks.map((block) => block.id);
    const ops = [
      ...blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })),
      ...old.map((blockId) => ({ type: "remove_block" as const, blockId })),
    ];
    const replaced = editor.apply({ ops, actor: editor.actor, addToHistory: false });
    if (!replaced.ok) throw new Error(replaced.error.message);
  }, JSON.stringify(blocks));
}

/** Each block of the document: its text, or its type in angle brackets. */
const outline = (page: Page): Promise<string[]> =>
  page.evaluate(() => window.molatDemo.a.doc.blocks.map((block) => (block.content ? block.content.map((inline) => ("text" in inline ? inline.text : "")).join("") : `<${block.type}>`)));

const block = (page: Page, id: string) => page.locator(`#pane-a [data-block-id="${id}"]`);

/** Whether the browser's caret is in the block the document's caret is in, not beside it. */
const isCaretInItsBlock = (page: Page): Promise<boolean> =>
  page.evaluate(() => {
    const { selection } = window.molatDemo.a;
    const caret = getSelection()!;
    if (selection.kind !== "text" || !caret.isCollapsed) return false;
    return !!document.querySelector(`#pane-a [data-block-id="${selection.head.blockId}"]`)?.contains(caret.focusNode);
  });

/** Lets the browser move its caret, which it does a frame or more after the paste. */
const settle = (page: Page): Promise<void> => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)))));

for (const kind of kinds) {
  const mark = `<${textless[kind].type}>`;

  test.describe(`after a pasted ${kind}`, () => {
    async function pasteAtEnd(page: Page, inputMode: string): Promise<void> {
      await openWith(page, inputMode, [paragraph("first", "First"), textless[kind], paragraph("last", "")]);
      await block(page, "x").click();
      await page.keyboard.press("ControlOrMeta+c");
      await block(page, "last").click();
      await page.keyboard.press("ControlOrMeta+v");
      await expect.poll(() => outline(page)).toEqual(["First", mark, mark, ""]);
      await settle(page);
    }

    test("typing goes in the paragraph below it", async ({ page, inputMode }) => {
      await pasteAtEnd(page, inputMode);
      expect(await isCaretInItsBlock(page)).toBe(true);
      await page.keyboard.type("Zed");
      expect(await outline(page)).toEqual(["First", mark, mark, "Zed"]);
      await page.keyboard.press("ControlOrMeta+z");
      await page.keyboard.press("ControlOrMeta+z");
      expect(await outline(page)).toEqual(["First", mark, ""]);
    });

    test("Enter adds a paragraph below it", async ({ page, inputMode }) => {
      await pasteAtEnd(page, inputMode);
      await page.keyboard.press("Enter");
      await page.keyboard.type("Zed");
      expect(await outline(page)).toEqual(["First", mark, mark, "", "Zed"]);
    });

    test("undo takes it out, and typing goes where it was pasted", async ({ page, inputMode }) => {
      await pasteAtEnd(page, inputMode);
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => outline(page)).toEqual(["First", mark, ""]);
      await settle(page);
      await page.keyboard.type("Zed");
      expect(await outline(page)).toEqual(["First", mark, "Zed"]);
    });

    test("typing goes between it and the rest of the text it was pasted into", async ({ page, inputMode }) => {
      await openWith(page, inputMode, [paragraph("first", "First"), textless[kind], paragraph("last", "ab")]);
      await block(page, "x").click();
      await page.keyboard.press("ControlOrMeta+c");
      await block(page, "last").click();
      await page.keyboard.press("Home");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ControlOrMeta+v");
      await expect.poll(() => outline(page)).toEqual(["First", mark, "a", mark, "b"]);
      await settle(page);
      await page.keyboard.type("Z");
      expect(await outline(page)).toEqual(["First", mark, "a", mark, "Zb"]);
    });
  });

  for (const [where, blocks] of [
    ["ends", [paragraph("a", "One"), textless[kind]]],
    ["starts", [textless[kind], paragraph("a", "One")]],
  ] as const) {
    const whole = blocks.map((part) => ("content" in part ? "One" : mark));

    test.describe(`Mod+A when the document ${where} with a ${kind}`, () => {
      test.beforeEach(async ({ page, inputMode }) => {
        await openWith(page, inputMode, blocks);
        await block(page, "a").click();
        await page.keyboard.press("End");
        await page.keyboard.press("ControlOrMeta+a");
        await settle(page);
      });

      test("selects everything, and typing replaces it", async ({ page }) => {
        expect(await page.evaluate(() => window.molatDemo.a.selection)).toEqual({ kind: "blocks", blockIds: blocks.map((part) => part.id) });
        await page.keyboard.type("New");
        expect(await outline(page)).toEqual(["New"]);
        // The letter that replaced the selection is a step of its own, as over selected text.
        await page.keyboard.press("ControlOrMeta+z");
        await page.keyboard.press("ControlOrMeta+z");
        expect(await outline(page)).toEqual(whole);
      });

      test("copies and pastes everything", async ({ page }) => {
        await page.keyboard.press("ControlOrMeta+c");
        await page.keyboard.press("ControlOrMeta+v");
        await expect.poll(() => page.evaluate(() => window.molatDemo.a.doc.blocks.some((part) => part.id === "a"))).toBe(false);
        // Below something without text there is a paragraph to type in.
        expect(await outline(page)).toEqual(where === "ends" ? [...whole, ""] : whole);
        await settle(page);
        await page.keyboard.type("Z");
        expect(await outline(page)).toEqual(where === "ends" ? [...whole, "Z"] : [mark, "OneZ"]);
      });

      test("cuts everything, and a paste brings it back", async ({ page }) => {
        await page.keyboard.press("ControlOrMeta+x");
        await expect.poll(() => outline(page)).toEqual([""]);
        await page.keyboard.press("ControlOrMeta+v");
        await expect.poll(() => outline(page)).toEqual(where === "ends" ? [...whole, ""] : whole);
      });
    });
  }
}

test("Mod+A in a large document that ends with an image off screen selects the image too", async ({ page, inputMode }) => {
  await page.goto(`/bench.html?input=${inputMode}&blocks=3000`);
  await page.waitForFunction(() => !!window.bench && window.bench.mount.paintedAt > 0);
  await page.evaluate((image) => {
    const { editor } = window.bench;
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: editor.doc.blocks.length, block: image }], actor: editor.actor });
  }, textless.image);
  await page.locator("#editor [data-block-id]").first().click();
  await page.keyboard.press("ControlOrMeta+a");
  await settle(page);
  expect(await page.evaluate(() => { const { selection } = window.bench.editor; return selection.kind === "blocks" ? selection.blockIds.length : 0; })).toBe(3001);
  await page.keyboard.press("Backspace");
  expect(await page.evaluate(() => window.bench.editor.doc.blocks.map((part) => part.content?.length))).toEqual([0]);
});
