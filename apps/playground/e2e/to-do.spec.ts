// To-do items in a real browser: real clicks and keys tick them, the caret and focus stay, and the box is beside its text.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { docText, expect, modelSelection, openPlain, select, test } from "./fixtures.ts";

const item = (id: string, text: string, ...inside: Block[]): Block => ({ id, type: "task_item", children: [{ id: `${id}-text`, type: "paragraph", content: [{ text }] }, ...inside] });
const list: Block = { id: "todo", type: "task_list", children: [item("milk", "buy milk"), item("bread", "buy bread")] };

/** Opens the editing page with a to-do list above its two paragraphs. */
async function openWithList(page: Page, inputMode: "auto" | "editcontext" | "contenteditable"): Promise<void> {
  await openPlain(page, inputMode);
  await page.evaluate((block) => void window.molat.controller.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: JSON.parse(block) as Block }], actor: { kind: "user", id: "e2e" }, addToHistory: false }), JSON.stringify(list));
}

const box = (page: Page, id: string) => page.locator(`#editor [data-block-id="${id}"] > input`);
const isTicked = (page: Page, id: string) => page.evaluate((id) => window.molat.controller.doc.blocks[0]!.children!.find((child) => child.id === id)!.attrs?.checked === true, id);
const hasFocus = (page: Page) => page.evaluate(() => document.activeElement?.id === "editor");

test("a click ticks an item in one undo step, and the caret and focus stay in the text", async ({ page, inputMode }) => {
  await openWithList(page, inputMode);
  await select(page, ["p2", 1]);
  await page.keyboard.type("x");
  const caret = await modelSelection(page);
  await box(page, "bread").click();
  await expect(box(page, "bread")).toBeChecked();
  expect(await isTicked(page, "bread")).toBe(true);
  expect(await isTicked(page, "milk")).toBe(false);
  expect(await modelSelection(page)).toEqual(caret);
  expect(await hasFocus(page)).toBe(true);

  await page.keyboard.type("y");
  expect(await docText(page)).toBe("buy milk\nbuy bread\none\ntxywo");
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(box(page, "bread")).not.toBeChecked();
  expect(await docText(page)).toBe("buy milk\nbuy bread\none\ntxwo");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(box(page, "bread")).toBeChecked();
});

test("a click ticks an item without bringing the focus to the text", async ({ page, inputMode }) => {
  await openWithList(page, inputMode);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await box(page, "milk").click();
  await expect(box(page, "milk")).toBeChecked();
  expect(await isTicked(page, "milk")).toBe(true);
  expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
});

test("Mod+Enter ticks the item the caret is in, and Enter at its end starts an unticked one", async ({ page, inputMode }) => {
  await openWithList(page, inputMode);
  await select(page, ["bread-text", 9]);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(box(page, "bread")).toBeChecked();
  await page.keyboard.press("Enter");
  await page.keyboard.type("eggs");
  expect(await docText(page)).toBe("buy milk\nbuy bread\neggs\none\ntwo");
  await expect(page.locator("#editor li > input")).toHaveCount(3);
  await expect(page.locator("#editor li > input").nth(2)).not.toBeChecked();
  // Tab goes on indenting, never to a box.
  await page.keyboard.press("Tab");
  expect(await hasFocus(page)).toBe(true);
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.locator("#editor li > input").nth(2)).toBeChecked();
  await expect(box(page, "bread")).toBeChecked();
});

test("Enter at the start of a ticked item opens an unticked one above, and the caret and the tick stay with the text", async ({ page, inputMode }) => {
  await openWithList(page, inputMode);
  await box(page, "bread").click();
  await select(page, ["bread-text", 0]);
  await page.keyboard.press("Enter");
  await page.keyboard.type("x");
  expect(await docText(page)).toBe("buy milk\n\nxbuy bread\none\ntwo");
  await expect(page.locator("#editor li > input").nth(1)).not.toBeChecked();
  await expect(page.locator("#editor li > input").nth(2)).toBeChecked();
});

test("read-only, a box can't be changed", async ({ page, inputMode }) => {
  await openWithList(page, inputMode);
  await page.evaluate(() => window.molat.view.setReadOnly(true));
  await expect(box(page, "milk")).toBeDisabled();
  await box(page, "milk").click({ force: true });
  await select(page, ["milk-text", 1]);
  await page.keyboard.press("ControlOrMeta+Enter");
  expect(await isTicked(page, "milk")).toBe(false);
  await expect(box(page, "milk")).not.toBeChecked();
  await page.evaluate(() => window.molat.view.setReadOnly(false));
  await box(page, "milk").click();
  await expect(box(page, "milk")).toBeChecked();
});

test("the box is beside the first line of its text, and the text lines up with a bulleted list's", async ({ page, inputMode }) => {
  await openWithList(page, inputMode);
  const long = "a line long enough to wrap in this editor ".repeat(8).trim();
  await page.evaluate(
    (blocks) => void window.molat.controller.apply({ ops: (JSON.parse(blocks) as Block[]).map((block) => ({ type: "insert_block" as const, parentId: null, index: 1, block })), actor: { kind: "user", id: "e2e" } }),
    JSON.stringify([
      { id: "bullets", type: "bullet_list", children: [{ id: "dot", type: "list_item", children: [{ id: "dot-text", type: "paragraph", content: [{ text: "dot" }] }] }, { id: "dash", type: "list_item", children: [{ id: "dash-text", type: "paragraph", content: [{ text: "dash" }] }] }] },
      { id: "more", type: "task_list", children: [item("long", long, { id: "inner", type: "task_list", children: [item("nested", "nested")] }), { id: "titled", type: "task_item", children: [{ id: "titled-text", type: "heading", attrs: { level: 1 }, content: [{ text: "Title" }] }] }] },
    ]),
  );
  const places = await page.evaluate(() => {
    const firstLine = (id: string) => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector(`#editor [data-block-id="${id}"]`)!);
      const { left, top, bottom } = range.getClientRects()[0]!;
      return { left, top, bottom };
    };
    const items = ["milk", "long", "nested", "titled"].map((id) => {
      const { right, top, bottom } = document.querySelector(`#editor [data-block-id="${id}"] > input`)!.getBoundingClientRect();
      return { id, box: { right, middle: (top + bottom) / 2 }, text: firstLine(`${id}-text`) };
    });
    return { items, bullet: firstLine("dot-text") };
  });
  for (const { id, box, text } of places.items) {
    expect(box.right, id).toBeLessThan(text.left);
    expect(box.middle, id).toBeGreaterThan(text.top);
    expect(box.middle, id).toBeLessThan(text.bottom);
  }
  expect(Math.abs(places.items[0]!.text.left - places.bullet.left)).toBeLessThan(1);
  // Two lines of a to-do list are as far apart as two of a bulleted one.
  const steps = await page.evaluate(() => {
    const step = (first: string, second: string) => document.querySelector(`#editor [data-block-id="${second}"]`)!.getBoundingClientRect().top - document.querySelector(`#editor [data-block-id="${first}"]`)!.getBoundingClientRect().top;
    return { toDo: step("milk-text", "bread-text"), bullets: step("dot-text", "dash-text") };
  });
  expect(Math.abs(steps.toDo - steps.bullets)).toBeLessThan(1);
});

test("in the demo, a tick in Ana's pane shows in Ben's, and Ben's own click unticks it for both", async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate((block) => void window.molatDemo.a.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: JSON.parse(block) as Block }], actor: window.molatDemo.a.actor }), JSON.stringify(list));
  const ana = page.locator('#pane-a [data-block-id="milk"] > input');
  const ben = page.locator('#pane-b [data-block-id="milk"] > input');
  await ana.click();
  await expect(ben).toBeChecked();
  await ben.click();
  await expect(ana).not.toBeChecked();
});

test("while suggesting, a tick is a suggestion that a second click takes back", async ({ page, inputMode }) => {
  await openWithList(page, inputMode);
  await page.evaluate(() => void window.molat.controller.run("setSuggesting", { on: true }));
  await box(page, "milk").click();
  await expect(box(page, "milk")).toBeChecked();
  await expect(page.locator('#editor [data-block-id="milk"]')).toHaveAttribute("data-suggested-from", "was: unchecked");
  await box(page, "milk").click();
  await expect(box(page, "milk")).not.toBeChecked();
  await expect(page.locator('#editor [data-block-id="milk"]')).not.toHaveAttribute("data-suggested-change");
});

test("while suggesting, a refused tick says why in sight, wherever in a long list it was", async ({ page, inputMode }) => {
  await page.goto(`/suggestions.html?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatSuggestions);
  await page.evaluate((block) => {
    const author = { kind: "user" as const, id: "ann" };
    const { controller } = window.molatSuggestions;
    controller.apply({
      ops: [
        { type: "insert_block", parentId: null, index: 0, block: JSON.parse(block) as Block },
        { type: "set_block", blockId: "more1", attrs: { checked: true }, suggestion: { kind: "set", suggestion: "tick", author, previous: { blockType: "task_item" } } },
      ],
      actor: author,
    });
    controller.run("setSuggesting", { on: true });
  }, JSON.stringify({ id: "long", type: "task_list", children: Array.from({ length: 60 }, (_, i) => item(`more${i}`, `item ${i}`)) }));
  const tick = page.locator('[data-block-id="more1"] > input');
  await tick.click();
  await expect(page.getByText("This already has a suggested change.")).toBeInViewport({ ratio: 1 });
  await expect(tick).toBeChecked();
});
