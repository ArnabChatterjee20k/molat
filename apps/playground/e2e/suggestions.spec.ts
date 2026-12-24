import type { Block } from "@molat/engine";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode, browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
  await page.goto(`/suggestions.html?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatSuggestions);
});

test("toggle, type, then accept from the card", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const toggle = page.getByRole("button", { name: "Suggest changes" });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-pressed", "true");

  // The click on the toggle kept focus in the text, so the caret can be put at the end of the last paragraph.
  await surface.locator('[data-block-id="last"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" a new idea");
  await expect(surface.locator("ins", { hasText: "a new idea" })).toHaveCount(1);

  // The caret is at the end of what was typed: its card is open, and pressing Accept keeps the words.
  const card = page.locator(".molat-suggestion-card-content");
  await expect(card).toBeVisible();
  // The name the page gives for the id "you".
  await expect(card).toContainText("Suggested by You");
  await expect(surface.locator("ins", { hasText: "a new idea" })).toHaveAttribute("aria-description", "Suggested insertion by You");
  await card.getByRole("button", { name: "Accept suggestion" }).click();

  await expect(surface.locator("ins", { hasText: "a new idea" })).toHaveCount(0);
  await expect(surface.locator('[data-block-id="last"]')).toHaveText("Add your own words here: a new idea");
});

test("Mod+Alt+Enter and Mod+Alt+Backspace resolve the suggestion at the caret, and do nothing elsewhere", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const blockCount = () => page.evaluate(() => window.molatSuggestions.controller.doc.blocks.length);
  const blocksBefore = await blockCount();

  // No suggestion at the caret: no new block, nothing deleted.
  await surface.locator('[data-block-id="last"]').click();
  await page.keyboard.press("End");
  await page.keyboard.press("ControlOrMeta+Alt+Enter");
  await page.keyboard.press("ControlOrMeta+Alt+Backspace");
  await expect(surface.locator('[data-block-id="last"]')).toHaveText("Add your own words here:");
  expect(await blockCount()).toBe(blocksBefore);

  // In "leaps": Mod+Alt+Enter keeps it and drops "jumps".
  await surface.locator('ins[data-suggestion="s-leap"]').click();
  await page.keyboard.press("ControlOrMeta+Alt+Enter");
  await expect(surface.locator('[data-block-id="fox"]')).toHaveText("The quick brown fox leaps over the lazy dog.");
  expect(await blockCount()).toBe(blocksBefore);

  // In "should": Mod+Alt+Backspace keeps the original words.
  await surface.locator('ins[data-suggestion="s-tone"]').click();
  await page.keyboard.press("ControlOrMeta+Alt+Backspace");
  await expect(surface.locator('ins[data-suggestion="s-tone"], del[data-suggestion="s-tone"]')).toHaveCount(0);
  await expect(surface.locator('[data-block-id="tone"]')).toContainText("We think that we ship this on Friday");
  expect(await blockCount()).toBe(blocksBefore);
});

test("a hovered card stays beside its suggestion when the block is drawn again", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const leap = surface.locator('ins[data-suggestion="s-leap"]');
  const card = page.locator(".molat-suggestion-card-content");
  await leap.hover();
  await expect(card).toBeVisible();
  await expect(card).toContainText("more vivid");

  // Someone else adds to the end of the same paragraph: the view draws the block again, with a new element for "leaps" in the same place.
  const before = await leap.elementHandle();
  await page.evaluate(() => {
    const editor = window.molatSuggestions.controller;
    editor.apply({ ops: [{ type: "insert_inline", blockId: "fox", offset: 49, inlines: [{ text: " Yes." }] }], actor: { kind: "user", id: "ben" }, addToHistory: false });
  });
  await expect(surface.locator('[data-block-id="fox"]')).toContainText("lazy dog. Yes.");
  expect(await before!.evaluate((element) => element.isConnected)).toBe(false);
  // Make the popover measure its anchor again.
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: size.width - 40, height: size.height });

  await expect(card).toBeVisible();
  await expect
    .poll(async () => {
      const word = (await leap.boundingBox())!;
      const box = (await card.boundingBox())!;
      return Math.abs(box.y - (word.y + word.height)) < 40 && Math.abs(box.x - word.x) < 80;
    })
    .toBe(true);
});

test("removing a block while suggesting marks it, and the panel accepts or rejects it", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const panel = page.locator("#panel");
  const ids = () => page.evaluate(() => window.molatSuggestions.controller.doc.blocks.map((block) => block.id));
  const before = await ids();
  await page.getByRole("button", { name: "Suggest changes" }).click();

  const suggestRemoval = async (id: string) => {
    await page.evaluate((blockId) => {
      const editor = window.molatSuggestions.controller;
      editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "blocks", blockIds: [blockId] }, addToHistory: false });
    }, id);
    await surface.press("Delete");
  };
  const extra = surface.locator('[data-block-id="extra"]');
  const row = panel.locator('[data-block="extra"] [data-suggestion]');

  await suggestRemoval("extra");
  await expect(extra).toHaveAttribute("data-suggested-change", "remove");
  await expect(extra).toHaveCSS("text-decoration-line", "line-through");
  await expect(row).toContainText("Remove block: Text");
  await expect(row).toContainText("This whole paragraph can go.");
  expect(await ids()).toEqual(before);

  await row.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(extra).not.toHaveAttribute("data-suggested-change");
  await expect(extra).toHaveCSS("text-decoration-line", "none");
  await expect(row).toHaveCount(0);

  await suggestRemoval("extra");
  await row.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(extra).toHaveCount(0);
  expect(await ids()).toEqual(before.filter((id) => id !== "extra"));

  // A block without text, chosen with the pointer.
  await surface.locator('[data-block-id="divider"]').click();
  await page.keyboard.press("Delete");
  await expect(surface.locator('[data-block-id="divider"]')).toHaveAttribute("data-suggested-change", "remove");
  await expect(panel.locator('[data-block="divider"]')).toContainText("Remove block: Divider");
});

test("a suggested break shows a paragraph mark that the caret skips, and its card resolves it", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const block = surface.locator('[data-block-id="second-half"]');
  expect(await block.evaluate((element) => getComputedStyle(element, "::before").content)).toContain("¶");
  await expect(surface.locator('[data-block-id="plan"]')).toHaveAttribute("data-suggested-from", "was: Heading 1");

  // The mark is not text: typing at the start goes before the first letter.
  await block.click();
  await page.keyboard.press("Home");
  const card = page.locator(".molat-suggestion-card-content");
  await expect(card).toContainText("New paragraph break");
  await page.keyboard.type("Then a");
  await expect(block).toHaveText("Then aAnother starts here.");

  await page.keyboard.press("Home");
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Reject suggestion" }).click();
  await expect(block).toHaveCount(0);
  await expect(surface.locator('[data-block-id="first-half"]')).toHaveText("One thought ends here.Then aAnother starts here.");
});

test("Tab and Shift+Tab in a list are suggested one at a time: the item's former place is labelled, and rejecting gives the list back", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const item = (id: string, text: string) => ({ id, type: "list_item", children: [{ id: `${id}-text`, type: "paragraph", content: [{ text }] }] });
  const list: Block = { id: "fruit", type: "bullet_list", children: [item("apple", "Apple"), item("banana", "Banana"), item("papaya", "Papaya")] };
  await page.evaluate((json) => {
    const editor = window.molatSuggestions.controller;
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: JSON.parse(json) as Block }], actor: editor.actor });
  }, JSON.stringify(list));
  await page.getByRole("button", { name: "Suggest changes" }).click();
  await surface.locator('[data-block-id="banana-text"]').click();
  await page.keyboard.press("Tab");

  const moved = surface.locator('[data-block-id="banana"]');
  await expect(moved).toHaveAttribute("data-suggested-change", "move");
  await expect(surface.locator('[data-block-id="apple"] [data-block-id="banana"]')).toHaveCount(1);
  const spot = surface.locator('[data-block-id="fruit"] > li[data-suggested-change="moved"]');
  await expect(spot).toHaveCount(1);
  expect(await spot.evaluate((element) => getComputedStyle(element, "::after").content)).toBe('"Moved from here"');
  await expect(page.locator("molat-suggestions-panel")).toContainText("Move block: List item");

  // Shift+Tab puts it back, and nothing is suggested any more.
  await page.keyboard.press("Shift+Tab");
  await expect(spot).toHaveCount(0);
  await expect(moved).not.toHaveAttribute("data-suggested-change");

  await page.keyboard.press("Tab");
  const card = page.locator(".molat-suggestion-card-content");
  await card.getByRole("button", { name: "Reject suggestion" }).click();
  expect(await page.evaluate(() => window.molatSuggestions.controller.doc.blocks[0])).toEqual(list);
});

test("a suggested move shows \"Moved from here\" in the former place, one entry in the panel, and rejecting it from the card puts the block back", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  const order = () => surface.evaluate((root) => [...root.children].map((element) => element.getAttribute("data-block-id")));
  const before = await order();
  await page.getByRole("button", { name: "Suggest changes" }).click();
  await page.evaluate(() => {
    const editor = window.molatSuggestions.controller;
    editor.apply({ ops: [{ type: "move_block", blockId: "extra", parentId: null, index: 0 }], actor: editor.actor });
  });
  const spot = surface.locator('[data-suggested-change="moved"]');
  await expect(spot).toHaveCount(1);
  expect(await spot.evaluate((element) => [getComputedStyle(element, "::after").content, getComputedStyle(element).textDecorationLine])).toEqual(['"Moved from here"', "none"]);
  await expect(surface.locator('[data-block-id="extra"]')).toHaveAttribute("data-suggested-change", "move");
  const rows = page.locator("molat-suggestions-panel [data-suggestion]").filter({ hasText: "Move block: Text" });
  await expect(rows).toHaveCount(1);

  await spot.hover();
  const card = page.locator(".molat-suggestion-card-content");
  await expect(card).toContainText("Move block: Text");
  await card.getByRole("button", { name: "Reject suggestion" }).click();
  await expect(spot).toHaveCount(0);
  await expect(rows).toHaveCount(0);
  expect(await order()).toEqual(before);
});

test("pointing at a block suggested for removal opens its card", async ({ page }) => {
  const list = page.locator('.molat-editor-surface [data-block-id="old-list"]');
  await page.locator('.molat-editor-surface [data-block-id="old-1-text"]').hover();
  const card = page.locator(".molat-suggestion-card-content");
  await expect(card).toContainText("Remove block: Bulleted list");
  await card.getByRole("button", { name: "Accept suggestion" }).click();
  await expect(list).toHaveCount(0);
});

/** What the last paragraph's content is after its first words, marks included. */
const pasted = (page: Page) => page.evaluate(() => window.molatSuggestions.controller.doc.blocks.find((block) => block.id === "last")!.content);

/** Selects text through the model, with the editor focused. */
async function select(page: Page, blockId: string, from: number, to: number): Promise<void> {
  await page.evaluate(
    ([id, anchor, head]) => {
      const editor = window.molatSuggestions.controller;
      document.querySelector<HTMLElement>(".molat-editor-surface")!.focus();
      editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId: id, offset: anchor }, head: { blockId: id, offset: head } }, addToHistory: false });
    },
    [blockId, from, to] as const,
  );
}

for (const [what, blockId, from, to, text] of [
  ["a block suggested for removal", "old-1-text", 3, 7, "item"],
  ["suggested deletions and insertions", "fox", 20, 30, "jumpsleaps"],
] as const) {
  test(`text copied from ${what} pastes with its own formatting only`, async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await select(page, blockId, from, to);
    await page.keyboard.press("ControlOrMeta+c");
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
    await select(page, "last", 24, 24);
    await page.keyboard.press("ControlOrMeta+v");
    expect(await pasted(page)).toEqual([{ text: `Add your own words here:${text}` }]);
  });
}

test("text dragged out of a suggestion carries its own formatting only", async ({ page }) => {
  await page.evaluate(() => {
    const target = document.createElement("div");
    target.id = "drop";
    target.textContent = "Drop here";
    target.style.cssText = "position: fixed; top: 0; right: 0; width: 200px; height: 60px";
    target.addEventListener("dragover", (event) => event.preventDefault());
    target.addEventListener("drop", (event) => {
      event.preventDefault();
      target.dataset.html = event.dataTransfer!.getData("text/html");
      target.dataset.text = event.dataTransfer!.getData("text/plain");
    });
    document.body.append(target);
  });
  await select(page, "tone", 3, 22);
  const word = (await page.locator('del[data-suggestion="s-tone"]').boundingBox())!;
  await page.mouse.move(word.x + word.width / 2, word.y + word.height / 2);
  await page.mouse.down();
  await page.mouse.move(word.x + word.width / 2 + 20, word.y, { steps: 4 });
  await page.locator("#drop").hover();
  await page.mouse.up();
  const drop = page.locator("#drop");
  await expect(drop).toHaveAttribute("data-text", "think that weshould");
  // The browser may put its own <meta> first.
  expect((await drop.getAttribute("data-html"))!.replace(/^<meta[^>]*>/, "")).toBe("think that weshould");
});

test("accepting with the keyboard from the panel moves focus to the next suggestion", async ({ page }) => {
  const panel = page.locator("#panel");
  await panel.locator('[data-suggestion="s-leap"]').getByRole("button", { name: "Accept", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(panel.locator('[data-suggestion="s-leap"]')).toHaveCount(0);
  await expect(panel.locator('[data-suggestion="s-tone"]').getByRole("button", { name: "Accept", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel.locator('[data-suggestion="s-filler"]').getByRole("button", { name: "Accept", exact: true })).toBeFocused();
});

test("undo and redo work in the panel after accepting with the keyboard, and the focus goes back to what was pressed", async ({ page }) => {
  const panel = page.locator("#panel");
  const accept = (id: string) => panel.locator(`[data-suggestion="${id}"]`).getByRole("button", { name: "Accept", exact: true });
  await accept("s-leap").focus();
  await page.keyboard.press("Enter");
  await expect(accept("s-leap")).toHaveCount(0);
  await expect(accept("s-tone")).toBeFocused();

  await page.keyboard.press("ControlOrMeta+z");
  await expect(accept("s-leap")).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(accept("s-leap")).toHaveCount(0);
  await expect(accept("s-tone")).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(accept("s-leap")).toBeVisible();

  // Accept all leaves an empty list: the focus is on the panel, and one undo brings everything back.
  const count = await panel.locator("[data-suggestion]").count();
  const acceptAll = panel.getByRole("button", { name: "Accept all", exact: true });
  await acceptAll.focus();
  await page.keyboard.press("Enter");
  await expect(panel).toContainText("No suggestions.");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(panel.locator("[data-suggestion]")).toHaveCount(count);
  await expect(acceptAll).toBeFocused();
  await page.keyboard.press("ControlOrMeta+y");
  await expect(panel).toContainText("No suggestions.");
});

test("an undo in the panel that takes back something else leaves the focus where it is", async ({ page }) => {
  const panel = page.locator("#panel");
  const button = (id: string, name: string) => panel.locator(`[data-suggestion="${id}"]`).getByRole("button", { name, exact: true });
  await button("s-leap", "Accept").focus();
  await page.keyboard.press("Enter");
  await expect(button("s-leap", "Accept")).toHaveCount(0);
  // Undone from the text, then something typed.
  await page.locator('del[data-suggestion="s-tone"]').click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(button("s-leap", "Accept")).toBeVisible();
  const text = () => page.evaluate(() => JSON.stringify(window.molatSuggestions.controller.doc));
  const before = await text();
  await page.keyboard.type("hello");
  expect(await text()).not.toBe(before);

  await button("s-filler", "Reject").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(text).toBe(before);
  await expect(button("s-filler", "Reject")).toBeFocused();
});

test("blocks with an image, tasks, code, a table and a mention copied from the editor paste back as themselves", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const src = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  await page.evaluate((address) => {
    const editor = window.molatSuggestions.controller;
    const blocks: Block[] = [
      { id: "copy-title", type: "heading", attrs: { level: 3 }, content: [{ text: "Title" }] },
      { id: "copy-image", type: "image", attrs: { src: address, alt: "A map", width: 20, height: 10 } },
      { id: "copy-tasks", type: "task_list", children: [true, false].map((checked, i) => ({ id: `copy-task-${i}`, type: "task_item", attrs: { checked }, children: [{ id: `copy-task-${i}-text`, type: "paragraph", content: [{ text: "do" }] }] })) },
      { id: "copy-code", type: "code_block", attrs: { language: "ts" }, content: [{ text: "if (a)\n  b();" }] },
      { id: "copy-table", type: "table", children: [{ id: "copy-c", type: "table_column", attrs: { width: 120, header: true } }, { id: "copy-d", type: "table_column" }, { id: "copy-r", type: "table_row", children: ["copy-c", "copy-d"].map((column) => ({ id: `${column}-cell`, type: "table_cell", attrs: { column }, children: [{ id: `${column}-text`, type: "paragraph", content: [{ text: "in" }] }] })) }] },
      { id: "copy-mention", type: "paragraph", content: [{ text: "ask " }, { type: "mention", attrs: { id: "u1", label: "Ana" } }, { text: " now" }] },
      { id: "copy-text", type: "paragraph", content: [{ text: "see " }, { text: "it", marks: [{ type: "link", attrs: { href: "https://example.com/" } }] }] },
      { id: "copy-target", type: "paragraph", content: [] },
    ];
    const from = editor.doc.blocks.length;
    editor.apply({ ops: blocks.map((block, i) => ({ type: "insert_block", parentId: null, index: from + i, block })), actor: editor.actor });
    document.querySelector<HTMLElement>(".molat-editor-surface")!.focus();
    editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId: "copy-title", offset: 0 }, head: { blockId: "copy-text", offset: 6 } }, addToHistory: false });
  }, src);
  await page.keyboard.press("ControlOrMeta+c");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("A map");
  await select(page, "copy-target", 0, 0);
  await page.keyboard.press("ControlOrMeta+v");
  const after = await page.evaluate(() => {
    const blocks = window.molatSuggestions.controller.doc.blocks;
    type Read = Pick<(typeof blocks)[number], "type" | "attrs" | "content" | "children">;
    // Ids are new, and cells name their column by id.
    const read = ({ type, attrs, content, children }: Read): object => ({ type, attrs: type === "table_cell" ? {} : (attrs ?? {}), content, children: children?.map(read) });
    return blocks.slice(blocks.findIndex((block) => block.id === "copy-text") + 1).map(read);
  });
  const text = (value: string) => ({ type: "paragraph", attrs: {}, content: [{ text: value }] });
  const cell = { type: "table_cell", attrs: {}, children: [text("in")] };
  expect(after).toEqual([
    { type: "heading", attrs: { level: 3 }, content: [{ text: "Title" }] },
    { type: "image", attrs: { src, alt: "A map", width: 20, height: 10 } },
    { type: "task_list", attrs: {}, children: [{ type: "task_item", attrs: { checked: true }, children: [text("do")] }, { type: "task_item", attrs: { checked: false }, children: [text("do")] }] },
    { type: "code_block", attrs: { language: "ts" }, content: [{ text: "if (a)\n  b();" }] },
    { type: "table", attrs: {}, children: [{ type: "table_column", attrs: { width: 120, header: true } }, { type: "table_column", attrs: {} }, { type: "table_row", attrs: {}, children: [cell, cell] }] },
    { type: "paragraph", attrs: {}, content: [{ text: "ask " }, { type: "mention", attrs: { id: "u1", label: "Ana" } }, { text: " now" }] },
    { type: "paragraph", attrs: {}, content: [{ text: "see " }, { text: "it", marks: [{ type: "link", attrs: { href: "https://example.com/" } }] }] },
  ]);
});

test("a task, part of a task list, of code and of a line pastes the same after a cut as after a copy", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => {
    const editor = window.molatSuggestions.controller;
    const blocks: Block[] = [
      { id: "cut-tasks", type: "task_list", children: [true, false].map((checked, i) => ({ id: `cut-task-${i}`, type: "task_item", attrs: { checked }, children: [{ id: `cut-task-${i}-text`, type: "paragraph", content: [{ text: "do it" }] }] })) },
      { id: "cut-code", type: "code_block", content: [{ text: "a\n  b\nc" }] },
      { id: "cut-line", type: "paragraph", content: [{ text: "the brown fox" }] },
      { id: "cut-target", type: "paragraph", content: [] },
      { id: "cut-middle", type: "paragraph", content: [{ text: "leftright" }] },
      { id: "cut-end", type: "paragraph", content: [] },
    ];
    const from = editor.doc.blocks.length;
    editor.apply({ ops: blocks.map((block, i) => ({ type: "insert_block", parentId: null, index: from + i, block })), actor: editor.actor });
  });
  const pastedFrom = async (key: "c" | "x", from: readonly [string, number], to: readonly [string, number], isMidSentence = false) => {
    const undoable = await page.evaluate(
      ([start, end]) => {
        const editor = window.molatSuggestions.controller;
        document.querySelector<HTMLElement>(".molat-editor-surface")!.focus();
        editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId: start[0], offset: start[1] }, head: { blockId: end[0], offset: end[1] } }, addToHistory: false });
        return JSON.stringify(editor.doc);
      },
      [from, to] as const,
    );
    await page.keyboard.press(`ControlOrMeta+${key}`);
    if (key === "x") await page.keyboard.press("ControlOrMeta+z");
    await (isMidSentence ? select(page, "cut-middle", 4, 4) : select(page, "cut-target", 0, 0));
    await page.keyboard.press("ControlOrMeta+v");
    const pasted = await page.evaluate(([before, after]) => {
      const { blocks } = window.molatSuggestions.controller.doc;
      const read = ({ type, attrs, content, children }: Pick<Block, "type" | "attrs" | "content" | "children">): object => ({ type, ...(attrs?.checked ? { checked: true } : {}), content, children: children?.map(read) });
      return blocks.slice(blocks.findIndex((block) => block.id === before) + 1, blocks.findIndex((block) => block.id === after)).map(read);
    }, isMidSentence ? ["cut-target", "cut-end"] : ["cut-line", "cut-middle"]);
    await page.keyboard.press("ControlOrMeta+z");
    expect(await page.evaluate(() => JSON.stringify(window.molatSuggestions.controller.doc))).toBe(undoable);
    return pasted;
  };
  const item = (text: string, checked: boolean) => ({ type: "task_item", ...(checked ? { checked } : {}), children: [{ type: "paragraph", content: [{ text }] }] });
  for (const key of ["c", "x"] as const) {
    expect(await pastedFrom(key, ["cut-task-0-text", 3], ["cut-task-1-text", 2])).toEqual([{ type: "task_list", children: [item("it", true), item("do", false)] }]);
    expect(await pastedFrom(key, ["cut-code", 1], ["cut-code", 6])).toEqual([{ type: "paragraph", content: [{ type: "hard_break" }, { text: "  b" }, { type: "hard_break" }] }]);
    expect(await pastedFrom(key, ["cut-task-0-text", 0], ["cut-task-0-text", 5], true)).toEqual([{ type: "paragraph", content: [{ text: "leftdo itright" }] }]);
    expect(await pastedFrom(key, ["cut-code", 1], ["cut-code", 2], true)).toEqual([{ type: "paragraph", content: [{ text: "left" }, { type: "hard_break" }, { text: "right" }] }]);
    expect(await pastedFrom(key, ["cut-code", 0], ["cut-code", 2], true)).toEqual([{ type: "paragraph", content: [{ text: "lefta" }, { type: "hard_break" }, { text: "right" }] }]);
    expect(await pastedFrom(key, ["cut-line", 3], ["cut-line", 10])).toEqual([{ type: "paragraph", content: [{ text: " brown " }] }]);
  }
});

/** Double-clicks the first word of a block, as a person selects it. */
async function selectFirstWord(page: Page, block: Locator): Promise<void> {
  const id = await block.getAttribute("data-block-id");
  const selected = () => page.evaluate(() => window.molatSuggestions.controller.selection);
  // Blocks scrolled into view for the first time can still change height, which moves the word away from where it was measured.
  await expect(async () => {
    await block.evaluate((element) => element.scrollIntoView({ block: "center" }));
    const box = (await block.boundingBox())!;
    await page.mouse.dblclick(box.x + 10, box.y + box.height / 2);
    await expect.poll(selected, { timeout: 1000 }).toMatchObject({ kind: "text", anchor: { blockId: id, offset: 0 }, head: { blockId: id, offset: 3 } });
  }).toPass();
}

test("Ctrl+K and the Link button open the link popover, and the typed address goes in it, not in the text", async ({ page }) => {
  const block = page.locator(`.molat-editor-surface [data-block-id="last"]`);
  const field = page.getByRole("textbox", { name: "Link address" });
  await selectFirstWord(page, block);
  await page.keyboard.press("Control+k");
  await expect(field).toBeFocused();
  // Nothing to open yet.
  await expect(page.getByRole("link", { name: "Open link" })).toBeHidden();
  await page.keyboard.type("example.com");
  await page.keyboard.press("Enter");
  await expect(block).toHaveText("Add your own words here:");
  await expect(block.locator("a")).toHaveText("Add");
  await expect(block.locator("a")).toHaveAttribute("href", "https://example.com");
  await expect(page.locator(".molat-editor-surface")).toBeFocused();

  await selectFirstWord(page, block);
  // The toolbar is above the text, out of view: pressing its button brings the words and the popover back on screen.
  await page.getByRole("button", { name: "Link", exact: true }).click();
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport();
  await expect(block).toBeInViewport();
  await expect(field).toHaveValue("https://example.com");
  await page.getByRole("button", { name: "Remove link" }).click();
  await expect(block.locator("a")).toHaveCount(0);
  await expect(block).toHaveText("Add your own words here:");
});

test("a table can be changed after it is inserted", async ({ page }) => {
  const rows = page.locator(".molat-editor-surface tr");
  await page.locator(`.molat-editor-surface [data-block-id="last"]`).click();
  await page.keyboard.press("End");
  await page.getByRole("button", { name: "Insert table" }).click();
  await page.keyboard.press("Enter");
  await expect(rows).toHaveCount(3);
  await rows.first().evaluate((element) => element.scrollIntoView({ block: "center" }));
  await page.getByRole("button", { name: "Table options" }).click();
  await page.getByRole("menuitem", { name: "Insert row below" }).click();
  await expect(rows).toHaveCount(4);
});

test("a list pasted in the middle of a list item, while suggesting: accepting gives three items, rejecting the one there was", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const surface = page.locator(".molat-editor-surface");
  const items = surface.locator("li").filter({ hasNot: page.locator("li") });
  await page.evaluate(() => {
    const editor = window.molatSuggestions.controller;
    const blockIds = editor.doc.blocks.map((block) => block.id);
    editor.run("acceptSuggestions", { blockIds });
    const line = { id: "line", type: "paragraph", content: [{ text: "before " }, { text: "after", marks: [{ type: "bold" }] }] };
    const list = { id: "list", type: "bullet_list", children: [{ id: "item", type: "list_item", children: [line] }] };
    editor.apply({ ops: [...blockIds.map((blockId) => ({ type: "remove_block" as const, blockId })), { type: "insert_block", parentId: null, index: 0, block: list }], actor: editor.actor });
  });
  await page.getByRole("button", { name: "Suggest changes" }).click();
  await surface.getByText("before").click();
  await page.keyboard.press("Home");
  for (let i = 0; i < "before ".length; i++) await page.keyboard.press("ArrowRight");
  await page.evaluate(() => navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob(["<ul><li>one</li></ul>"], { type: "text/html" }) })]));
  await page.keyboard.press("ControlOrMeta+v");
  await expect(items).toHaveText(["before ", "one", "after"]);
  // The text after the caret moved: it was neither struck nor typed again.
  await expect(surface.locator("del")).toHaveCount(0);
  await expect(surface.locator("ins", { hasText: "after" })).toHaveCount(0);
  await page.locator("#panel").getByRole("button", { name: "Reject all", exact: true }).click();
  await expect(items).toHaveText(["before after"]);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(items).toHaveText(["before ", "one", "after"]);
  await page.locator("#panel").getByRole("button", { name: "Accept all", exact: true }).click();
  await expect(items).toHaveText(["before ", "one", "after"]);
  await expect(surface.locator("strong")).toHaveText(["after"]);
});

test("a list pasted over a line, while suggesting: the line can be kept and the list accepted from the panel", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const surface = page.locator(".molat-editor-surface");
  const panel = page.locator("#panel");
  const last = surface.locator('[data-block-id="last"]');
  const text = (await last.textContent())!;
  await page.getByRole("button", { name: "Suggest changes" }).click();
  await last.click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await page.evaluate(() => navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob(["<ul><li>pasted item</li></ul>"], { type: "text/html" }) })]));
  await page.keyboard.press("ControlOrMeta+v");
  await expect(last.locator("del")).toHaveText(text);
  // The line goes with its text, in one suggestion; the list is another.
  const row = (words: string) => panel.locator("[data-suggestion]").filter({ hasText: words });
  await expect(row("Remove empty line")).toContainText(text);
  await expect(row("Remove empty line")).not.toContainText("Has content now");
  await row("Remove empty line").getByRole("button", { name: "Reject", exact: true }).click();
  await row("pasted item").getByRole("button", { name: "Accept", exact: true }).click();
  await expect(last).toHaveText(text);
  await expect(last.locator("del")).toHaveCount(0);
  await expect(surface.locator("li", { hasText: "pasted item" })).toHaveCount(1);
});

for (const press of ["click", "tap"] as const) {
  test.describe(`with a ${press}`, () => {
    test.use({ hasTouch: press === "tap" });

    test("the first one on a suggestion shows its card, and so does one after the card was dismissed", async ({ page }) => {
      const leap = page.locator('.molat-editor-surface ins[data-suggestion="s-leap"]');
      const card = page.locator(".molat-suggestion-card-content");
      await leap[press]();
      await expect(page.locator(".molat-editor-surface")).toBeFocused();
      await page.evaluate(() => new Promise((done) => setTimeout(done, 300)));
      await expect(card).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(card).toBeHidden();
      await leap[press]();
      await expect(card).toBeVisible();
      // Above the card, which covers the lines below its words: how many depends on the fonts.
      await page.locator('[data-block-id="title"]')[press]();
      await expect(card).toBeHidden();
    });
  });
}

test("Enter in text that Delete joined from the next list item starts a new item there", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  await page.evaluate(() => {
    const editor = window.molatSuggestions.controller;
    const item = (id: string, text: string) => ({ id: `item-${id}`, type: "list_item", children: [{ id, type: "paragraph", content: [{ text }] }] });
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: editor.doc.blocks.length, block: { id: "chores", type: "bullet_list", children: [item("milk", "milk"), item("bread", "bread")] } }], actor: { kind: "user", id: "ben" }, addToHistory: false });
  });
  await page.getByRole("button", { name: "Suggest changes" }).click();
  await surface.locator('[data-block-id="milk"]').click();
  await page.keyboard.press("End");
  await page.keyboard.press("Delete");
  // The first press goes from the end of "milk" to the start of "bread".
  for (let i = 0; i < 2; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await page.keyboard.type("X");

  const items = () => page.evaluate(() => {
    const editor = window.molatSuggestions.controller;
    const list = editor.doc.blocks.find(({ id }) => id === "chores");
    return list!.children!.map(({ children }) => children![0]!.content!.map((inline) => ("text" in inline && !inline.marks?.some(({ type }) => type === "deletion") ? inline.text : "")).join(""));
  });
  await expect.poll(items).toEqual(["milkb", "Xread", ""]);
  await expect(surface.locator('[data-block-id="bread"] del')).toHaveText("bread");
  // One press takes back what was typed, the next the Enter.
  await page.keyboard.press("ControlOrMeta+z");
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(items).toEqual(["milk", "bread"]);
});

test("Backspace right after Enter in joined text takes the new item out of the list", async ({ page }) => {
  const surface = page.locator(".molat-editor-surface");
  await page.evaluate(() => {
    const editor = window.molatSuggestions.controller;
    const item = (id: string, text: string) => ({ id: `item-${id}`, type: "list_item", children: [{ id, type: "paragraph", content: [{ text }] }] });
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: editor.doc.blocks.length, block: { id: "chores", type: "bullet_list", children: [item("milk", "milk"), item("bread", "bread")] } }], actor: { kind: "user", id: "ben" }, addToHistory: false });
  });
  await page.getByRole("button", { name: "Suggest changes" }).click();
  await surface.locator('[data-block-id="milk"]').click();
  for (const key of ["End", "Delete", "Enter", "Backspace"]) await page.keyboard.press(key);
  await page.keyboard.type("X");

  const last = () => page.evaluate(() => {
    const { type, content } = window.molatSuggestions.controller.doc.blocks.at(-1)!;
    return [type, content?.map((inline) => ("text" in inline ? inline.text : "")).join("")];
  });
  await expect.poll(last).toEqual(["paragraph", "Xbread"]);
  // What was typed, the Backspace, the Enter and the Delete.
  for (let i = 0; i < 4; i++) await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => page.evaluate(() => {
    const list = window.molatSuggestions.controller.doc.blocks.at(-1)!;
    return [list.id, ...list.children!.map(({ children }) => children![0]!.content)];
  })).toEqual(["chores", [{ text: "milk" }], [{ text: "bread" }]]);
});
