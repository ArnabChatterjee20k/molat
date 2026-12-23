import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

const slashMenu = (page: Page) => page.locator(".molat-slash-menu-content:visible");
const noMatch = (page: Page) => slashMenu(page).getByText("No matching blocks");

/** Every text block of the first editor, in order, as "type: text". */
const lines = (page: Page) =>
  page.evaluate(() => {
    const found: string[] = [];
    const read = (block: Block): void => {
      if (block.content) found.push(`${block.type}: ${block.content.map((inline) => ("text" in inline ? inline.text : "\n")).join("")}`);
      block.children?.forEach(read);
    };
    window.molatDemo.a.doc.blocks.forEach(read);
    return found;
  });

/** Shows only these blocks, with the caret at the end of the block `id`. */
async function show(page: Page, blocks: readonly Block[], id: string): Promise<void> {
  await page.evaluate(
    ([shown, id]) => {
      const blocks = JSON.parse(shown) as Block[];
      const editor = window.molatDemo.a;
      const old = editor.doc.blocks.map((block) => block.id);
      const added = blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block }));
      editor.apply({ ops: [...added, ...old.map((blockId) => ({ type: "remove_block" as const, blockId }))], actor: editor.actor });
      (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
      const textOf = (block: Block): string => block.id === id ? (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("") : (block.children ?? []).map(textOf).join("");
      const point = { blockId: id, offset: blocks.map(textOf).join("").length };
      editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: point, head: point } });
    },
    [JSON.stringify(blocks), id] as const,
  );
}

const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

test("Enter after a slash word that matches no block closes the menu and starts a new line", async ({ page }) => {
  await show(page, [line("p1", "")], "p1");
  await page.keyboard.type("/usr");
  await expect(noMatch(page)).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(slashMenu(page)).toHaveCount(0);
  await page.keyboard.type("next");
  expect(await lines(page)).toEqual(["paragraph: /usr", "paragraph: next"]);
  await expect(slashMenu(page)).toHaveCount(0);
});

test("Enter typed straight after the slash word starts a new line in the middle of a text", async ({ page }) => {
  await show(page, [line("p1", "It is in ")], "p1");
  await page.keyboard.type("/usr\nand on");
  expect(await lines(page)).toEqual(["paragraph: It is in /usr", "paragraph: and on"]);
  await expect(slashMenu(page)).toHaveCount(0);
});

test("Tab in a list item that ends in such a word indents the item", async ({ page }) => {
  const item = (id: string, text: string): Block => ({ id, type: "list_item", children: [line(`${id}-text`, text)] });
  await show(page, [{ id: "list", type: "bullet_list", children: [item("one", "One"), item("two", "")] }], "two-text");
  await page.keyboard.type("/usr");
  await expect(noMatch(page)).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(slashMenu(page)).toHaveCount(0);
  await expect(page.locator("#pane-a li li")).toHaveText("/usr");
});

test("the arrow keys leave such a word for the line above and below", async ({ page }) => {
  await show(page, [line("p1", "Above"), line("p2", ""), line("p3", "Below")], "p2");
  const caretBlock = () => page.evaluate(() => {
    const { selection } = window.molatDemo.a;
    return selection.kind === "text" ? selection.head.blockId : null;
  });
  for (const [key, id] of [["ArrowUp", "p1"], ["ArrowDown", "p3"]] as const) {
    await page.locator('#pane-a [data-block-id="p2"]').click();
    await page.keyboard.press("End");
    await page.keyboard.type(" /usr");
    await expect(noMatch(page)).toBeVisible();
    await page.keyboard.press(key);
    await expect(slashMenu(page)).toHaveCount(0);
    await expect.poll(caretBlock).toBe(id);
  }
});

test("Escape closes the menu and stays on the line, and a word that matches is still chosen with Enter", async ({ page }) => {
  await show(page, [line("p1", "")], "p1");
  await page.keyboard.type("/usr");
  await expect(noMatch(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(slashMenu(page)).toHaveCount(0);
  await page.keyboard.type("x");
  expect(await lines(page)).toEqual(["paragraph: /usrx"]);
  // Deleting back to a word that matches lists it again.
  await page.keyboard.press("Enter");
  await page.keyboard.type("/h2q");
  await expect(noMatch(page)).toBeVisible();
  await page.keyboard.press("Backspace");
  await expect(slashMenu(page).getByRole("option", { name: "Heading 2" })).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.type("Title");
  expect(await lines(page)).toEqual(["paragraph: /usrx", "heading: Title"]);
});

test("Enter typed straight after a word that matches still chooses the block", async ({ page }) => {
  await show(page, [line("p1", "")], "p1");
  await page.keyboard.type("/h2\nTitle");
  expect(await lines(page)).toEqual(["heading: Title"]);
});

test("Enter in code starts a new line when the only block that matches can't be chosen there", async ({ page }) => {
  await show(page, [{ id: "c1", type: "code_block", content: [{ text: "cd " }] }], "c1");
  await page.keyboard.type("/emoji");
  await expect(slashMenu(page).getByRole("option")).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Enter");
  await page.keyboard.type("ls");
  expect(await lines(page)).toEqual(["code_block: cd /emoji\nls"]);
  await expect(slashMenu(page)).toHaveCount(0);
});

test("Shift+Enter after such a word breaks the line", async ({ page }) => {
  await show(page, [line("p1", "")], "p1");
  await page.keyboard.type("/usr");
  await expect(noMatch(page)).toBeVisible();
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("on");
  await expect(slashMenu(page)).toHaveCount(0);
  expect(await lines(page)).toEqual(["paragraph: /usr\non"]);
});
