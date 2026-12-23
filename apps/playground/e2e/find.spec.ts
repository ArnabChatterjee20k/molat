// The find bar (Mod+F in the text), on the real engine and view: it finds text of a long document that isn't drawn yet (#638).
import type { Page } from "@playwright/test";
import type { Doc } from "@molat/engine";
import type { MolatEditor, MolatFindBar } from "@molat/elements";
import { expect, test } from "./fixtures.ts";

const BLOCKS = 5000;

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

/** Shows `doc` in Ana's pane, in an editor of its own, and puts the caret at its start. */
async function show(page: Page, doc: Doc, isSuggesting = false): Promise<void> {
  await page.evaluate(
    ({ doc, isSuggesting }) => {
      const pane = document.querySelector<MolatEditor>("#pane-a")!;
      pane.controller = null;
      pane.doc = doc as unknown as Doc;
      document.querySelector<MolatFindBar>("section:has(#pane-a) molat-find-bar")!.controller = pane.controller;
      if (isSuggesting) pane.controller!.run("setSuggesting", { on: true });
      pane.view!.focus();
    },
    { doc: doc as unknown as Record<string, never>, isSuggesting },
  );
}

const paragraphs = (...texts: string[]): Doc => ({ blocks: texts.map((text, i) => ({ id: `p${i}`, type: "paragraph", content: [{ text }] })) });
const long: Doc = paragraphs(...Array.from({ length: BLOCKS }, (_, i) => (i % 1000 === 700 ? `Here is the needle number ${i}.` : `Paragraph ${i} says nothing of note.`)));

const bar = (page: Page) => page.locator("section:has(#pane-a) molat-find-bar").getByRole("search");
const field = (page: Page, name: string) => bar(page).getByRole("textbox", { name });
const count = (page: Page) => bar(page).getByRole("status").first();
const text = (page: Page) => page.evaluate(() => document.querySelector<MolatEditor>("#pane-a")!.doc!.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")));

/** The text marked as found in Ana's pane, and the match stepped to. */
function marked(page: Page): Promise<{ found: string[]; current: string[] }> {
  return page.evaluate(() => {
    const read = (name: string) =>
      [...(CSS.highlights.get(name) ?? [])].map((mark) => {
        const range = document.createRange();
        range.setStart(mark.startContainer, mark.startOffset);
        range.setEnd(mark.endContainer, mark.endOffset);
        return range.toString();
      });
    return { found: read("molat-found"), current: read("molat-found-current") };
  });
}

/** Where the match stepped to is on screen, once the page has stopped moving; null when it isn't drawn. */
function currentBox(page: Page): Promise<{ top: number; bottom: number; height: number } | null> {
  return page.evaluate(async () => {
    const box = () => {
      const [mark] = [...(CSS.highlights.get("molat-found-current") ?? [])];
      if (!mark) return null;
      const range = document.createRange();
      range.setStart(mark.startContainer, mark.startOffset);
      range.setEnd(mark.endContainer, mark.endOffset);
      const { top, bottom } = range.getBoundingClientRect();
      return { top, bottom, height: innerHeight };
    };
    for (let before = box(); ; ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const now = box();
      if (JSON.stringify(now) === JSON.stringify(before)) return now;
      before = now;
    }
  });
}

test("finds text far below what is drawn, brings it into sight, and steps around the document", async ({ page }) => {
  await show(page, long);
  expect(await page.locator("#pane-a [data-block-id]").count()).toBeLessThan(BLOCKS / 5);
  await page.keyboard.press("ControlOrMeta+f");
  await expect(field(page, "Find")).toBeFocused();
  await page.keyboard.type("needle");
  await expect(count(page)).toHaveText("1 of 5");

  for (const [key, number] of [["Enter", 1700], ["F3", 2700], ["ControlOrMeta+g", 3700], ["Shift+Enter", 2700], ["Enter", 3700], ["Enter", 4700], ["Enter", 700], ["Shift+F3", 4700]] as const) {
    await page.keyboard.press(key);
    await expect(count(page)).toHaveText(`${Math.floor(number / 1000) + 1} of 5`);
    const box = (await currentBox(page))!;
    expect(box, `match ${number} drawn`).not.toBeNull();
    expect(box.top, `match ${number} in sight`).toBeGreaterThan(0);
    expect(box.bottom, `match ${number} in sight`).toBeLessThan(box.height);
    await expect(page.locator(`#pane-a [data-block-id="p${number}"]`)).toBeInViewport();
  }
  await expect(bar(page)).toBeInViewport({ ratio: 1 });
});

test("covers no match in the first line, also on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await show(page, paragraphs("one two one two one two one two one two one two"));
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("two");
  await page.getByRole("button", { name: "Show replace" }).first().click();
  const box = (await currentBox(page))!;
  const { y, height } = (await bar(page).boundingBox())!;
  expect(box.top).toBeGreaterThan(y + height);
});

test("covers no match with the replace row in a low window, stepping either way", async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await show(page, paragraphs(...Array.from({ length: 60 }, (_, i) => `Paragraph ${i} is long enough to go on under the bar: ${"word ".repeat(i % 5)}cat here cat cat`)));
  await page.keyboard.press("ControlOrMeta+Alt+f");
  await field(page, "Find").fill("cat");
  await field(page, "Find").focus();
  for (const key of ["Enter", "Shift+Enter"]) {
    for (let i = 0; i < 45; i++) {
      await page.keyboard.press(key);
      const { match, cover } = await page.evaluate(() => {
        const [mark] = [...CSS.highlights.get("molat-found-current")!];
        const range = document.createRange();
        range.setStart(mark!.startContainer, mark!.startOffset);
        range.setEnd(mark!.endContainer, mark!.endOffset);
        const cover = document.querySelector("section:has(#pane-a) .molat-find-bar")!.getBoundingClientRect();
        const box = range.getBoundingClientRect();
        return { match: { top: box.top, left: box.left, right: box.right }, cover: { bottom: cover.bottom, left: cover.left, right: cover.right } };
      });
      const isClear = match.top >= cover.bottom - 1 || match.left > cover.right || match.right < cover.left;
      expect(isClear, `${key} ${i}: ${JSON.stringify({ match, cover })}`).toBe(true);
    }
  }
});

test("Escape gives the text the focus with the match selected, so typing goes on there", async ({ page }) => {
  await show(page, paragraphs("one two", "two three"));
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("two");
  expect(await marked(page)).toEqual({ found: ["two"], current: ["two"] });
  await page.keyboard.press("Enter");
  await expect(count(page)).toHaveText("2 of 2");
  await page.keyboard.press("Escape");
  await expect(bar(page)).toBeHidden();
  expect(await marked(page)).toEqual({ found: [], current: [] });
  await page.keyboard.type("2");
  expect(await text(page)).toEqual(["one two", "2 three"]);
});

test("opens with the selected text, and the count follows edits", async ({ page }) => {
  await show(page, paragraphs("cat dog", "a cat"));
  await page.keyboard.press("ControlOrMeta+Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowLeft");
  const selected = await page.evaluate(() => getSelection()!.toString());
  await page.keyboard.press("ControlOrMeta+f");
  await expect(field(page, "Find")).toHaveValue(selected);
  await field(page, "Find").fill("cat");
  await expect(count(page)).toHaveText("1 of 2");
  await page.evaluate(() => {
    const editor = document.querySelector<MolatEditor>("#pane-a")!.controller!;
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p0", offset: 0, inlines: [{ text: "cat " }] }], actor: { kind: "agent", id: "helper" } });
  });
  // Still on the same match, which is the second one now.
  await expect(count(page)).toHaveText("2 of 3");
  expect(await marked(page)).toEqual({ found: ["cat", "cat"], current: ["cat"] });
  await field(page, "Find").fill("bird");
  await expect(count(page)).toHaveText("No results");
  await expect(bar(page).getByRole("button", { name: "Next match" })).toBeDisabled();
});

test("replaces one match at a time, then the rest in one undo step", async ({ page }) => {
  await show(page, paragraphs("cat, cat and Cat", "no pets", "cat"));
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("cat");
  await bar(page).getByRole("button", { name: "Show replace" }).click();
  await expect(field(page, "Replace with")).toBeFocused();
  // The new text holds the old one: the next match is after it.
  await page.keyboard.type("a cat");
  await page.keyboard.press("Enter");
  expect(await text(page)).toEqual(["a cat, cat and Cat", "no pets", "cat"]);
  await expect(count(page)).toHaveText("2 of 4");
  await bar(page).getByRole("button", { name: "Match case" }).click();
  await expect(count(page)).toHaveText("2 of 3");
  await field(page, "Find").fill("Cat");
  await expect(count(page)).toHaveText("1 of 1");
  await bar(page).getByRole("button", { name: "Match case" }).click();
  await field(page, "Replace with").fill("dog");
  await bar(page).getByRole("button", { name: "Replace all" }).click();
  expect(await text(page)).toEqual(["a dog, dog and dog", "no pets", "dog"]);
  await expect(bar(page)).toContainText("Replaced 4");
  await page.keyboard.press("Escape");
  await page.locator("#pane-a [data-block-id='p1']").click();
  await page.keyboard.press("ControlOrMeta+z");
  expect(await text(page)).toEqual(["a cat, cat and Cat", "no pets", "cat"]);
});

test("while suggesting, a replacement is a suggestion", async ({ page }) => {
  await show(page, paragraphs("cat and cat"), true);
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("cat");
  await bar(page).getByRole("button", { name: "Show replace" }).click();
  await page.keyboard.type("dog");
  await page.keyboard.press("Enter");
  await expect(count(page)).toHaveText("1 of 1");
  await expect(page.locator("#pane-a del")).toHaveText("cat");
  await expect(page.locator("#pane-a ins")).toHaveText("dog");
  expect(await marked(page)).toEqual({ found: [], current: ["cat"] });
});

test("the toolbar's Find button and Mod+Alt+F open it, and pressing its buttons keeps the focus in the field", async ({ page }) => {
  await show(page, paragraphs("cat cats", "Cat"));
  await page.evaluate(() => {
    const pane = document.querySelector("section:has(#pane-a)")!;
    pane.querySelector("molat-toolbar")!.controller = document.querySelector<MolatEditor>("#pane-a")!.controller;
  });
  await page.locator("section:has(#pane-a) molat-toolbar").getByRole("button", { name: "Find" }).click();
  await expect(field(page, "Find")).toBeFocused();
  await page.keyboard.type("cat");
  await expect(count(page)).toHaveText("1 of 3");
  await bar(page).getByRole("button", { name: "Whole word" }).click();
  await expect(count(page)).toHaveText("1 of 2");
  await expect(field(page, "Find")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(count(page)).toHaveText("2 of 2");
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+Alt+f");
  await expect(field(page, "Find")).toBeFocused();
  await page.keyboard.press("ControlOrMeta+Alt+f");
  await expect(field(page, "Replace with")).toBeFocused();
  await page.keyboard.type("dog");
  await bar(page).getByRole("button", { name: "Replace all" }).click();
  await expect(field(page, "Replace with")).toBeFocused();
  expect(await text(page)).toEqual(["dog cats", "dog"]);
});

test("marks keep up with typing in their paragraph", async ({ page }) => {
  await show(page, paragraphs("one two one"));
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("one");
  // Read before the count is brought up to date.
  const found = await page.evaluate(() => {
    const editor = document.querySelector<MolatEditor>("#pane-a")!.controller!;
    editor.apply({ ops: [{ type: "insert_inline", blockId: "p0", offset: 11, inlines: [{ text: " one" }] }], actor: { kind: "agent", id: "helper" } });
    return (CSS.highlights.get("molat-found")?.size ?? 0) + (CSS.highlights.get("molat-found-current")?.size ?? 0);
  });
  expect(found).toBe(3);
});

test("fits a phone's width with the replace row", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await show(page, paragraphs("one"));
  await page.keyboard.press("ControlOrMeta+Alt+f");
  await page.keyboard.type("nothing like it");
  await expect(count(page)).toHaveText("No results");
  expect(await bar(page).evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect((await field(page, "Find").boundingBox())!.width).toBeGreaterThan(70);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("read-only text can be searched but not replaced", async ({ page }) => {
  await show(page, paragraphs("one", "two"));
  await page.evaluate(() => {
    document.querySelector<MolatEditor>("#pane-a")!.readOnly = true;
  });
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("two");
  await expect(count(page)).toHaveText("1 of 1");
  await expect(bar(page).getByRole("button", { name: /replace/i })).toHaveCount(0);
});
