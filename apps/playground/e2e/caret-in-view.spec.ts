import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

// #1051: what a person types is never out of their sight, and nothing others do scrolls their page.

const lines = Array.from({ length: 60 }, (_, index) => ({ id: `line${index}`, type: "paragraph", content: [{ text: `Line ${index}` }] }));

/** Ana's document becomes 60 lines, her caret goes to the end of one of them by a click, and the page is scrolled to `scrollTo`. */
async function openScrolledAway(page: Page, line: string, scrollTo: "top" | "bottom"): Promise<void> {
  await page.evaluate((blocks) => {
    const { a } = window.molatDemo;
    const old = a.doc.blocks.map(({ id }) => id);
    const ops = [...blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })), ...old.map((blockId) => ({ type: "remove_block", blockId }))];
    const applied = a.apply({ ops, actor: a.actor } as never);
    if (!applied.ok) throw new Error(JSON.stringify(applied.error));
  }, lines);
  const target = page.locator(`#pane-a [data-block-id="${line}"]`);
  await target.scrollIntoViewIfNeeded();
  await target.click();
  await page.keyboard.press("End");
  const end = { blockId: line, offset: `Line ${line.slice(4)}`.length };
  await expect.poll(() => page.evaluate(() => window.molatDemo.a.selection)).toEqual({ kind: "text", anchor: end, head: end });
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))));
  await page.evaluate((to) => window.scrollTo({ top: to === "top" ? 0 : document.documentElement.scrollHeight, behavior: "instant" }), scrollTo);
  await expect.poll(() => caretInWindow(page)).toBe(false);
}

/** Whether all of Ana's caret is in the window. */
function caretInWindow(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const { a } = window.molatDemo;
    if (a.selection.kind !== "text") throw new Error("no caret");
    const { view } = document.getElementById("pane-a") as HTMLElement & { view: { rectOf(selection: unknown): { y: number; height: number } | null } };
    const rect = view.rectOf({ kind: "text", anchor: a.selection.head, head: a.selection.head })!;
    return rect.y >= 0 && rect.y + rect.height <= window.innerHeight;
  });
}

const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

test.beforeEach(async ({ page, inputMode, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
  await page.setViewportSize({ width: 1280, height: 420 });
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

const keys = {
  typing: (page: Page) => page.keyboard.type("x"),
  Enter: (page: Page) => page.keyboard.press("Enter"),
  Backspace: (page: Page) => page.keyboard.press("Backspace"),
  "an arrow key": (page: Page) => page.keyboard.press("ArrowLeft"),
  "Shift and an arrow key": (page: Page) => page.keyboard.press("Shift+ArrowUp"),
  paste: async (page: Page) => {
    await page.evaluate(() => navigator.clipboard.writeText("pasted"));
    await page.keyboard.press("ControlOrMeta+KeyV");
  },
};

for (const [name, press] of Object.entries(keys)) {
  for (const [line, from] of [["line50", "top"], ["line5", "bottom"]] as const) {
    test(`${name} brings a caret that was scrolled out of the window back, from the ${from} of the page`, async ({ page }) => {
      await openScrolledAway(page, line, from);
      await press(page);
      await expect.poll(() => caretInWindow(page)).toBe(true);
    });
  }
}

test("undo and redo show the place they change", async ({ page }) => {
  await openScrolledAway(page, "line50", "top");
  await page.keyboard.type("x");
  await expect.poll(() => caretInWindow(page)).toBe(true);
  for (const key of ["ControlOrMeta+KeyZ", "ControlOrMeta+Shift+KeyZ"]) {
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await expect.poll(() => caretInWindow(page)).toBe(false);
    await page.keyboard.press(key);
    await expect.poll(() => caretInWindow(page)).toBe(true);
  }
});

test("typing and Enter with the caret in the window leave the page where it is, until the caret passes its edge", async ({ page }) => {
  await openScrolledAway(page, "line50", "top");
  await page.keyboard.type("x");
  await expect.poll(() => caretInWindow(page)).toBe(true);
  const before = await scrollY(page);
  await page.keyboard.type("yz");
  expect(await scrollY(page)).toBe(before);
  for (let count = 0; count < 15; count++) {
    await page.keyboard.press("Enter");
    expect(await caretInWindow(page)).toBe(true);
  }
  expect(await scrollY(page)).toBeGreaterThan(before);
});

test("what Ben or the app writes, and Mod+A, don't scroll Ana's page", async ({ page }) => {
  await openScrolledAway(page, "line50", "top");
  await page.evaluate(() => {
    const { a, b } = window.molatDemo;
    b.apply({ ops: [{ type: "insert_inline", blockId: "line50", offset: 0, inlines: [{ text: "Ben " }] }], actor: b.actor } as never);
    a.apply({ ops: [{ type: "insert_inline", blockId: "line49", offset: 0, inlines: [{ text: "An app " }] }], actor: a.actor } as never);
  });
  await expect(page.locator('#pane-a [data-block-id="line50"]')).toHaveText("Ben Line 50");
  await page.keyboard.press("ControlOrMeta+KeyA");
  await expect.poll(() => page.evaluate(() => window.molatDemo.a.selection)).toMatchObject({ head: { blockId: "line59" } });
  expect(await scrollY(page)).toBe(0);
});

test("in an editor that scrolls in a box of its own, the box scrolls to the caret", async ({ page }) => {
  await page.locator("#pane-a").evaluate((pane) => Object.assign(pane.style, { height: "200px", minHeight: "0", overflow: "auto" }));
  await openScrolledAway(page, "line50", "top");
  await page.locator("#pane-a").evaluate((pane) => (pane.scrollTop = 0));
  await page.keyboard.type("x");
  const isInBox = () =>
    page.locator("#pane-a").evaluate((pane) => {
      const edge = pane.getBoundingClientRect();
      const line = pane.querySelector('[data-block-id="line50"]')!.getBoundingClientRect();
      return line.top >= edge.top && line.bottom <= edge.bottom;
    });
  await expect.poll(isInBox).toBe(true);
  expect(await caretInWindow(page)).toBe(true);
});

test("an input method's text comes into sight while it is composed", async ({ page }) => {
  await openScrolledAway(page, "line50", "top");
  const client = await page.context().newCDPSession(page);
  await client.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await expect(page.locator('#pane-a [data-block-id="line50"]')).toHaveText("Line 50に");
  await expect.poll(() => caretInWindow(page)).toBe(true);
  await client.send("Input.insertText", { text: "に" });
});

for (const [name, first, last] of [["everything", null, null], ["35 lines", 5, 40]] as const) {
  test(`formatting ${name} with a key leaves the page where it is while some of the selection is in the window`, async ({ page }) => {
    await openScrolledAway(page, "line50", "top");
    if (first === null) await page.keyboard.press("ControlOrMeta+KeyA");
    else await selectLines(page, first, last);
    await scrollToLine(page, 12);
    const before = await scrollY(page);
    for (const key of ["ControlOrMeta+KeyB", "ControlOrMeta+KeyZ"]) {
      await page.keyboard.press(key);
      await expect(page.locator('#pane-a [data-block-id="line12"] [data-mark="bold"]')).toHaveCount(key === "ControlOrMeta+KeyB" ? 1 : 0);
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))));
      expect(await scrollY(page)).toBe(before);
    }
  });
}

test("formatting a selection that is all out of the window shows where it ends", async ({ page }) => {
  await openScrolledAway(page, "line50", "top");
  await selectLines(page, 30, 40);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
  await page.keyboard.press("ControlOrMeta+KeyB");
  await expect.poll(() => caretInWindow(page)).toBe(true);
});

test("formatting a selection that an editor's own scrolling box hides shows where it ends", async ({ page }) => {
  const pane = page.locator("#pane-a");
  await pane.evaluate((element) => Object.assign(element.style, { height: "200px", minHeight: "0", overflow: "auto" }));
  await openScrolledAway(page, "line50", "top");
  await page.setViewportSize({ width: 1280, height: 900 });
  await selectLines(page, 8, 10);
  await pane.evaluate((element) => (element.scrollTop = 0));
  await page.keyboard.press("ControlOrMeta+KeyB");
  await expect.poll(() => pane.evaluate((element) => element.querySelector('[data-block-id="line10"]')!.getBoundingClientRect().bottom <= element.getBoundingClientRect().bottom)).toBe(true);
});

/** Selects from the start of one line to the fourth character of another, the caret at the second. */
async function selectLines(page: Page, first: number, last: number): Promise<void> {
  await page.evaluate(
    ([from, to]) => {
      const { a } = window.molatDemo;
      a.apply({ ops: [], actor: a.actor, selectionAfter: { kind: "text", anchor: { blockId: `line${from}`, offset: 0 }, head: { blockId: `line${to}`, offset: 4 } } });
    },
    [first, last],
  );
}

/** Puts a line at the top of the window. */
async function scrollToLine(page: Page, line: number): Promise<void> {
  await page.locator(`#pane-a [data-block-id="line${line}"]`).evaluate((element) => element.scrollIntoView({ block: "start", behavior: "instant" }));
}
