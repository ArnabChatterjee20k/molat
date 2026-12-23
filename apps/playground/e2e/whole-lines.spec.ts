// Writing on under a table that ends the document, and what an edit after a triple click takes.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

const line = (id: string, text: string, type = "paragraph"): Block => ({ id, type, ...(type === "heading" ? { attrs: { level: 1 } } : {}), content: text ? [{ text }] : [] });
const item = (id: string, text: string): Block => ({ id: `${id}-item`, type: "list_item", children: [line(id, text)] });
const cell = (id: string, column: string): Block => ({ id: `${id}-cell`, type: "table_cell", attrs: { column, colspan: 1, rowspan: 1 }, children: [line(id, id)] });
const table: Block = {
  id: "table", type: "table", children: [
    { id: "x", type: "table_column", attrs: {} }, { id: "y", type: "table_column", attrs: {} },
    { id: "r1", type: "table_row", attrs: {}, children: [cell("a", "x"), cell("b", "y")] },
    { id: "r2", type: "table_row", attrs: {}, children: [cell("c", "x"), cell("d", "y")] },
  ],
};
const columns: Block = { id: "cols", type: "column_layout", children: [{ id: "c1", type: "layout_column", children: [line("left", "left")] }, { id: "c2", type: "layout_column", children: [line("right", "right")] }] };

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

/** Each block with text, as "type text". */
const outline = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const lines = (blocks: readonly Block[], around = ""): string[] =>
      blocks.flatMap((b) => (b.children ? lines(b.children, b.type === "list_item" ? "item " : around) : b.content ? [`${around}${b.type} ${b.content.map((i) => ("text" in i ? i.text : "")).join("")}`] : []));
    return lines(window.molatDemo.a.doc.blocks);
  });
const block = (page: Page, id: string) => page.locator(`#pane-a [data-block-id="${id}"]`);

for (const [name, last, from] of [["a table", table, "d"], ["columns", columns, "right"]] as const) {
  test(`ArrowDown and a click below ${name} at the end of the document give a line to write on`, async ({ page, inputMode }) => {
    await openWith(page, inputMode, [line("p", "Before"), last]);
    const before = await outline(page);
    const ways: Record<string, () => Promise<void>> = {
      ArrowDown: async () => {
        await block(page, from).click();
        await page.keyboard.press("ArrowDown");
      },
      "a click below": async () => {
        const box = (await block(page, last.id).boundingBox())!;
        await page.mouse.click(box.x + box.width / 2, box.y + box.height + 15);
      },
    };
    for (const [way, act] of Object.entries(ways)) {
      await act();
      await page.keyboard.type("after");
      await expect.poll(() => outline(page), way).toEqual([...before, "paragraph after"]);
      // With a line there, neither adds another.
      await act();
      await page.keyboard.type("!");
      expect((await outline(page)).length, way).toBe(before.length + 1);
      for (let press = 0; press < 5 && (await outline(page)).length > before.length; press++) await page.keyboard.press("ControlOrMeta+z");
      expect(await outline(page), way).toEqual(before);
    }
    // Suggesting can't add a line on its own: nothing goes, and nothing is added without a mark.
    await toolbar(page).getByRole("button", { name: /suggest/i }).click();
    for (const act of Object.values(ways)) await act();
    expect(await outline(page)).toEqual(before);
  });
}

const toolbar = (page: Page) => page.locator(".pane").first().locator("molat-toolbar");
const page1 = [line("h", "Title", "heading"), line("p", "First words"), { id: "list", type: "bullet_list", children: [item("i1", "one"), item("i2", "two")] }, line("end", "End")];

test("typing or deleting after a triple click changes that line only", async ({ page, inputMode }) => {
  await openWith(page, inputMode, page1);
  const before = await outline(page);
  for (const [index, id] of ["h", "p", "i1", "i2", "end"].entries()) {
    for (const [key, text] of [["N", "N"], ["Backspace", ""], ["Delete", ""]] as const) {
      await block(page, id).click({ clickCount: 3 });
      await page.keyboard.press(key);
      const kind = before[index]!.replace(/(heading|paragraph) .*/, "$1 ");
      await expect.poll(() => outline(page), `${id} ${key}`).toEqual(before.with(index, kind + text));
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => outline(page), `${id} ${key}, undone`).toEqual(before);
    }
  }
});

test("a heading or list chosen after a triple click changes that line only", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [line("a1", "One"), line("a2", "Two"), line("a3", "Three")]);
  await block(page, "a1").click({ clickCount: 3 });
  await toolbar(page).getByRole("combobox").click();
  await page.getByRole("option", { name: "Heading 2" }).click();
  await expect.poll(() => outline(page)).toEqual(["heading One", "paragraph Two", "paragraph Three"]);
  await block(page, "a2").click({ clickCount: 3 });
  await toolbar(page).getByRole("button", { name: "Bulleted list" }).click();
  await expect.poll(() => outline(page)).toEqual(["heading One", "item paragraph Two", "paragraph Three"]);
});

test("a copy after a triple click leaves the next line as it is for what is typed then, and a cut takes the line itself", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [line("a1", "One"), line("a2", "Two"), line("a3", "Three")]);
  await block(page, "a1").click({ clickCount: 3 });
  await page.keyboard.press("ControlOrMeta+c");
  await page.keyboard.type("New");
  await expect.poll(() => outline(page)).toEqual(["paragraph New", "paragraph Two", "paragraph Three"]);
  await block(page, "a2").click({ clickCount: 3 });
  await page.keyboard.press("ControlOrMeta+x");
  await expect.poll(() => outline(page)).toEqual(["paragraph New", "paragraph Three"]);
});

test("/table and Enter offer a table's size, not a table of contents", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [line("a1", "")]);
  await block(page, "a1").click();
  await page.keyboard.type("/table");
  await expect(page.locator("ui-trigger-menu-item[data-highlighted]:visible")).toHaveAttribute("value", "table");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(page.locator("#pane-a table")).toHaveCount(1);
});

test("typing after a triple click in a table or column changes that cell or column only", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [table, columns, line("end", "End")]);
  const before = await outline(page);
  for (const [index, id] of ["a", "b", "c", "d", "left", "right"].entries()) {
    await block(page, id).click({ clickCount: 3 });
    await page.keyboard.type("N");
    await expect.poll(() => outline(page), id).toEqual(before.with(index, "paragraph N"));
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => outline(page), id).toEqual(before);
  }
});
