// Selecting something whole, clicking outside the editor and clicking back into the text: the click decides where typing goes.
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect, openPlain, test } from "./fixtures.ts";

/** A workspace package as the playground's Vite server serves it. */
const moduleOf = (name: string): string => `/@fs${fileURLToPath(new URL(`../../../packages/${name}/src/index.ts`, import.meta.url))}`;

const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function openDemo(page: Page, inputMode: string): Promise<void> {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
}
const selected = (page: Page) => page.evaluate(() => window.molatDemo.a.selection);
const title = (page: Page) => page.locator('#pane-a [data-block-id="title"]');

/** Clicks the page around the editor, so the text loses the focus. */
async function clickOutside(page: Page): Promise<void> {
  await page.locator("header strong").first().click();
  await expect.poll(() => page.evaluate(() => document.activeElement === document.body)).toBe(true);
}

/** Clicks once in the middle of the title and types: the letter lands in the title, and `block` is still there. */
async function expectTypedInTitle(page: Page, block: string): Promise<void> {
  const before = await title(page).innerText();
  await title(page).click();
  await page.keyboard.type("X");
  await expect(title(page)).toHaveText(/X/);
  expect((await title(page).innerText()).replace("X", "")).toBe(before);
  await expect(page.locator(`#pane-a ${block}`)).toHaveCount(1);
}

for (const [name, block, position] of [
  ["chart", "molat-chart", { x: 2, y: 40 }],
  ["image", 'figure[data-block-id="picture"]', undefined],
  ["divider", 'hr[data-block-id="rule"]', undefined],
] as const) {
  test(`a click back into the text types there and keeps the ${name} that was selected`, async ({ page, inputMode }) => {
    await openDemo(page, inputMode);
    await page.evaluate(
      ([kind, src]) => {
        const editor = window.molatDemo.a;
        const caret = { blockId: "start", offset: 0 };
        editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
        if (kind === "chart") return void editor.run("insertChart", { sample: true });
        const inserted = kind === "image" ? { id: "picture", type: "image", attrs: { src, alt: "A picture" } } : { id: "rule", type: "horizontal_rule" };
        editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: inserted }], actor: editor.actor });
      },
      [name, pixel] as const,
    );
    await page.locator('#pane-a [data-block-id="start"]').click();
    await page.locator(`#pane-a ${block}`).click(position ? { position } : {});
    await expect.poll(async () => (await selected(page)).kind).toBe("blocks");
    await clickOutside(page);
    await expectTypedInTitle(page, block);
  });
}

test("a click back into the text types there and keeps the table cells that were selected", async ({ page, inputMode }) => {
  await page.goto(`/editing.html?doc=table&input=${inputMode}`);
  await page.waitForFunction(() => !!window.molat);
  const from = (await page.locator('[data-block-id="pa"]').boundingBox())!;
  const to = (await page.locator('[data-block-id="pe"]').boundingBox())!;
  await page.mouse.move(from.x + 4, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 8, to.y + to.height / 2, { steps: 8 });
  await page.mouse.up();
  const cells = page.locator("#editor .molat-table");
  await expect(page.locator("#editor td.molat-selected")).toHaveCount(5);
  const before = await cells.innerText();
  await clickOutside(page);
  await page.locator('[data-block-id="before"]').click();
  await page.keyboard.type("X");
  await expect(page.locator('[data-block-id="before"]')).toHaveText(/X/);
  expect(await cells.innerText()).toBe(before);
});

test("a click back into the text keeps selected words from being typed over", async ({ page, inputMode }) => {
  await openPlain(page, inputMode);
  await page.locator('[data-block-id="p1"]').dblclick();
  await clickOutside(page);
  await page.locator('[data-block-id="p2"]').click();
  await page.keyboard.type("X");
  await expect(page.locator('[data-block-id="p1"]')).toHaveText("one");
  await expect(page.locator('[data-block-id="p2"]')).toHaveText(/X/);
});

test("Tab comes back to what was selected, and a drag from outside the focus selects the words it covers", async ({ page, inputMode }) => {
  await openDemo(page, inputMode);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const caret = { blockId: "start", offset: 0 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    editor.run("insertChart", { sample: true });
  });
  await page.locator('#pane-a [data-block-id="start"]').click();
  await page.locator("#pane-a molat-chart").click({ position: { x: 2, y: 40 } });
  const chart = await selected(page);
  expect(chart.kind).toBe("blocks");
  const text = page.locator("#pane-a .molat-editor-surface");
  await page.keyboard.press("Shift+Tab");
  await expect(text).not.toBeFocused();
  await page.keyboard.press("Tab");
  await expect(text).toBeFocused();
  expect(await selected(page)).toEqual(chart);
  await clickOutside(page);
  const box = (await title(page).boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + box.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect.poll(() => selected(page)).toMatchObject({ kind: "text", anchor: { blockId: "title", offset: 0 }, head: { blockId: "title" } });
});

test("a click back into the text types there and keeps the embed that was selected", async ({ page, inputMode }) => {
  await openDemo(page, inputMode);
  await page.evaluate(
    async ([embedsModule, engineModule, input]) => {
      const { defineMolatEmbed, embedAttrsFor, embedBlock } = await import(/* @vite-ignore */ embedsModule!);
      const { createEditor } = await import(/* @vite-ignore */ engineModule!);
      defineMolatEmbed();
      const element = document.createElement("molat-editor");
      element.id = "with-embed";
      element.viewOptions = { input: input as "auto", customBlocks: [embedBlock] };
      element.controller = createEditor({
        blocks: [embedBlock],
        doc: { blocks: [{ id: "words", type: "paragraph", content: [{ text: "Words above the embed" }] }, { id: "embed", type: "embed", attrs: embedAttrsFor("https://vimeo.com/76979871") }] },
      });
      document.querySelector("header")!.after(element);
    },
    [moduleOf("embeds"), moduleOf("engine"), inputMode] as const,
  );
  const embed = page.locator("#with-embed molat-embed");
  const words = page.locator('#with-embed [data-block-id="words"]');
  await words.click();
  // The whole embed is its own controls, so a click in it plays it; the page selects it here.
  await page.evaluate(() => {
    const controller = document.querySelector<HTMLElementTagNameMap["molat-editor"]>("#with-embed")!.controller!;
    controller.apply({ ops: [], actor: controller.actor, addToHistory: false, selectionAfter: { kind: "blocks", blockIds: ["embed"] } });
  });
  await expect(embed).toHaveClass(/molat-selected/);
  await clickOutside(page);
  await words.click();
  await page.keyboard.type("X");
  await expect(words).toHaveText(/X/);
  await expect(embed).toHaveCount(1);
});
