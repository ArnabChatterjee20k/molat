// What a cut or copy of table cells puts on the clipboard: the cells that are selected, whole, and nothing else (#1248).
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, modelSelection, openPlain, select, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`/editing.html?input=${inputMode}&doc=table`);
  await page.waitForFunction(() => !!window.molat);
});

/** The middle of a block's text. */
async function middleOf(page: Page, id: string): Promise<{ x: number; y: number }> {
  return page.evaluate((id) => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector(`#editor [data-block-id="${id}"]`)!);
    const box = range.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }, id);
}

async function drag(page: Page, from: string, to: string): Promise<void> {
  const [start, end] = [await middleOf(page, from), await middleOf(page, to)];
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move((start.x + end.x) / 2, (start.y + end.y) / 2, { steps: 4 });
  await page.mouse.move(end.x, end.y, { steps: 4 });
  await page.mouse.up();
}

/** The clipboard's plain text, and the text of each cell in its HTML, row by row. */
const clipboard = (page: Page) =>
  page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const html = new DOMParser().parseFromString(await (await item!.getType("text/html")).text(), "text/html");
    return { text: await (await item!.getType("text/plain")).text(), rows: [...html.querySelectorAll("tr")].map((row) => [...row.cells].map((cell) => cell.textContent)) };
  });

/** Every text in the document, in order, without empty ones. */
const texts = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const read = (block: Block): string[] => (block.content ? [block.content.map((inline) => ("text" in inline ? inline.text : "")).join("")] : (block.children ?? []).flatMap(read));
    return window.molat.controller.doc.blocks.flatMap((block) => read(block as Block)).filter((text) => text !== "");
  });

const everything = ["Before", "Quarterly", "Name", "Q1", "Q2", "Apples", "Both quarters", "Dates", "Early", "Fine"];

for (const [name, from, to, cells, rows] of [
  ["two cells beside each other", "pd", "pe", ["d", "e"], [["Dates", "Early"]]],
  ["two cells, dragged backwards", "pe", "pd", ["d", "e"], [["Dates", "Early"]]],
  ["a whole row", "pd", "pf", ["d", "e", "f"], [["Dates", "Early", "Fine"]]],
  ["a column, without the cells beside it", "ph1", "pd", ["h1", "a", "d"], [["Name"], ["Apples"], ["Dates"]]],
  ["a rectangle that a merged cell is in", "pb", "pf", ["b", "e", "f"], [["Both quarters"], ["Early", "Fine"]]],
] as const) {
  test(`a drag over ${name}: copy takes them whole, and what a cut removes can be pasted back`, async ({ page, context, inputMode }) => {
    const start = await texts(page);
    expect(start.slice(0, everything.length)).toEqual(everything);
    await drag(page, from, to);
    await expect.poll(() => modelSelection(page)).toEqual({ kind: "blocks", blockIds: cells });
    const expected = { text: rows.map((row) => row.join("\t")).join("\n"), rows };
    await page.keyboard.press("ControlOrMeta+c");
    expect(await clipboard(page)).toEqual(expected);
    expect(await texts(page)).toEqual(start);

    await page.keyboard.press("ControlOrMeta+x");
    expect(await clipboard(page)).toEqual(expected);
    const cut: readonly string[] = rows.flat();
    expect(await texts(page)).toEqual(start.filter((text) => !cut.includes(text)));

    await page.keyboard.press("ControlOrMeta+v");
    expect((await texts(page)).sort()).toEqual([...start].sort());
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    expect(await texts(page)).toEqual(start);

    const other = await context.newPage();
    await openPlain(other, inputMode);
    await select(other, ["p2", 3]);
    await other.keyboard.press("ControlOrMeta+v");
    await expect.poll(() => texts(other)).toEqual(["one", "two", ...cut]);
  });
}

test("text dragged from outside a table into it, and out of it, is cut as far as it is selected", async ({ page }) => {
  const start = await texts(page);
  for (const [from, to] of [["before", "pe"], ["pe", "after"]] as const) {
    await drag(page, from, to);
    await expect.poll(async () => (await modelSelection(page)).kind).toBe("text");
    await page.keyboard.press("ControlOrMeta+x");
    const taken = (await clipboard(page)).text.replace(/\s/g, "");
    const left = (await texts(page)).join("").replace(/\s/g, "");
    expect([...(taken + left)].sort().join(""), `${from} to ${to}`).toBe([...start.join("").replace(/\s/g, "")].sort().join(""));
    await page.keyboard.press("ControlOrMeta+z");
    expect(await texts(page)).toEqual(start);
  }
});

test("a block this version doesn't know in a cell comes back with a cut and a paste", async ({ page }) => {
  const newer = { id: "n", type: "callout_v9", attrs: { tone: "warn" }, children: [{ id: "in", type: "paragraph", content: [{ text: "inside" }] }] };
  await page.evaluate((json) => window.molat.controller.applyRemote({ ops: [{ type: "insert_block", block: JSON.parse(json) as Block, parentId: "d", index: 0 }], actor: { kind: "user", id: "ben" } } as never), JSON.stringify(newer));
  const isThere = () => page.evaluate(() => JSON.stringify(window.molat.controller.doc.blocks).includes('"tone":"warn"'));
  await drag(page, "pd", "pe");
  await expect.poll(() => modelSelection(page)).toEqual({ kind: "blocks", blockIds: ["d", "e"] });
  await page.keyboard.press("ControlOrMeta+x");
  expect(await isThere()).toBe(false);
  await select(page, ["after", 5]);
  await page.keyboard.press("ControlOrMeta+v");
  expect(await isThere()).toBe(true);
});

test("dragged cells are dropped whole and stay where they were, also when they are let go on themselves", async ({ page }) => {
  const start = await texts(page);
  await drag(page, "pd", "pf");
  await expect.poll(() => modelSelection(page)).toEqual({ kind: "blocks", blockIds: ["d", "e", "f"] });
  await drag(page, "pe", "pe");
  await drag(page, "pe", "pf");
  expect(await texts(page)).toEqual(start);
  await drag(page, "pd", "pf");
  await drag(page, "pe", "after");
  await expect.poll(async () => (await texts(page)).length).toBeGreaterThan(start.length);
  const now = await texts(page);
  for (const text of ["Dates", "Early", "Fine"]) expect(now.filter((each) => each === text), text).toHaveLength(2);
});
