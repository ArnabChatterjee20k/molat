// Find and replace in a real browser: the keys, the highlights painted over the text, scrolling to a match, and two people.
import type { Page } from "@playwright/test";
import { expect, test, type InputModeOption } from "./fixtures.ts";

const paneA = "section.pane:has(#pane-a)";

async function openDemo(page: Page, inputMode: InputModeOption["inputMode"]) {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  return paneOf(page, paneA);
}

function paneOf(page: Page, pane: string) {
  const root = page.locator(pane);
  return {
    surface: root.locator(".molat-editor-surface"),
    start: root.locator('[data-block-id="start"]'),
    find: root.getByRole("textbox", { name: "Find", exact: true }),
    replacement: root.getByRole("textbox", { name: "Replace with" }),
    bar: root.getByRole("search"),
    count: root.locator(".molat-find-count"),
    button: (name: string) => root.getByRole("search").getByRole("button", { name, exact: true }),
  };
}

/** The highlighted texts under a name, in document order. */
const highlighted = (page: Page, name: string) =>
  page.evaluate((key) => {
    const ranges = [...(CSS.highlights.get(key) ?? [])].map((range) => {
      const live = document.createRange();
      live.setStart(range.startContainer, range.startOffset);
      live.setEnd(range.endContainer, range.endOffset);
      return live;
    });
    return ranges.sort((a, b) => a.compareBoundaryPoints(Range.START_TO_START, b)).map(String);
  }, name);

async function typeStart(page: Page, start: ReturnType<typeof paneOf>["start"], text: string) {
  await start.click();
  await page.keyboard.press("End");
  await page.keyboard.type(text);
}

test("Mod+F finds, Enter steps, Escape puts the caret on the match", async ({ page, inputMode }) => {
  const { start, find, bar, count, surface } = await openDemo(page, inputMode);
  await typeStart(page, start, "zig Zag zigzag");
  await page.keyboard.press("Home");
  await page.keyboard.press("ControlOrMeta+f");
  await expect(find).toBeFocused();
  // Opened by a key, it is there at once.
  expect(await bar.evaluate((element) => element.getAnimations({ subtree: true }).length)).toBe(0);
  await page.keyboard.type("zag");
  await expect(count).toHaveText("1 of 2");
  expect(await highlighted(page, "molat-match")).toEqual(["Zag", "zag"]);
  expect(await highlighted(page, "molat-current-match")).toEqual(["Zag"]);
  await page.keyboard.press("Enter");
  await expect(count).toHaveText("2 of 2");
  expect(await highlighted(page, "molat-current-match")).toEqual(["zag"]);
  await page.keyboard.press("Escape");
  await expect(bar).toBeHidden();
  await expect(surface).toBeFocused();
  expect(await highlighted(page, "molat-match")).toEqual([]);
  await page.keyboard.type("|");
  await expect(start).toHaveText("Start writing here: zig Zag zig|zag");
});

test("replaces one, then all as one undo step, and the other person gets it", async ({ page, inputMode }) => {
  const { start, find, replacement, count, button } = await openDemo(page, inputMode);
  const bens = paneOf(page, "section.pane:has(#pane-b)").start;
  await typeStart(page, start, "zig zig zig");
  await page.keyboard.press("Home");
  await page.keyboard.press("ControlOrMeta+Alt+f");
  await expect(find).toBeFocused();
  await page.keyboard.type("zig");
  await page.keyboard.press("ControlOrMeta+Alt+f");
  await expect(replacement).toBeFocused();
  await page.keyboard.type("zag");
  await page.keyboard.press("Enter");
  await expect(start).toHaveText("Start writing here: zag zig zig");
  await expect(count).toHaveText("1 of 2");
  await button("Replace all").click();
  await expect(replacement).toBeFocused();
  await expect(start).toHaveText("Start writing here: zag zag zag");
  await expect(bens).toHaveText("Start writing here: zag zag zag");
  await expect(count).toHaveText("No results");
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(start).toHaveText("Start writing here: zag zig zig");
  await expect(bens).toHaveText("Start writing here: zag zig zig");
});

test("the count and highlights follow what the other person types, and only this person sees them", async ({ page, inputMode }) => {
  const { start, count } = await openDemo(page, inputMode);
  const bens = paneOf(page, "section.pane:has(#pane-b)").start;
  await typeStart(page, start, "zig");
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("zig");
  await expect(count).toHaveText("1 of 1");
  expect(await page.evaluate(() => [...CSS.highlights.get("molat-match")!].every((range) => document.querySelector("#pane-a")!.contains(range.startContainer)))).toBe(true);
  await typeStart(page, bens, " and zig");
  await expect(count).toHaveText("1 of 2");
  await expect.poll(() => highlighted(page, "molat-match")).toEqual(["zig", "zig"]);
});

test("read-only, it finds and has no replace", async ({ page, inputMode }) => {
  const { start, find, count, replacement, button } = await openDemo(page, inputMode);
  await page.getByLabel("Read-only").check();
  await start.click();
  await page.keyboard.press("ControlOrMeta+Alt+f");
  await expect(find).toBeFocused();
  await page.keyboard.type("start writing");
  await expect(count).toHaveText("1 of 1");
  await expect(replacement).toBeHidden();
  await expect(button("Replace")).toHaveCount(0);
});

test("fits a phone's width, replace row included", async ({ page, inputMode }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { start, bar, find } = await openDemo(page, inputMode);
  await start.click();
  await page.keyboard.press("ControlOrMeta+Alt+f");
  await page.keyboard.type("e");
  expect(await bar.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect((await find.boundingBox())!.width).toBeGreaterThan(70);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("in a long document it counts text that isn't drawn, and going to a match draws it and scrolls to it", async ({ page, inputMode }) => {
  await openDemo(page, inputMode);
  await page.evaluate((input) => {
    document.body.innerHTML = `<section class="pane" id="long"><molat-find-bar></molat-find-bar></section>`;
    const editor = document.createElement("molat-editor");
    editor.viewOptions = { input };
    editor.doc = { blocks: Array.from({ length: 20_000 }, (_, i) => ({ id: `l${i}`, type: "paragraph", content: [{ text: i % 5_000 === 4_999 ? `needle ${i}` : `line ${i}` }] })) };
    document.querySelector("#long")!.append(editor);
    document.querySelector("molat-find-bar")!.controller = editor.controller;
  }, inputMode);
  const { surface, find, count, bar } = paneOf(page, "#long");
  expect(await page.evaluate(() => document.querySelector("molat-editor")!.view!.inputMode)).toBe(inputMode);
  await surface.locator('[data-block-id="l0"]').click();
  await expect(surface.locator('[data-block-id="l9999"]')).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+f");
  await page.keyboard.type("needle");
  await expect(count).toHaveText("1 of 4");
  await page.keyboard.press("Enter");
  await expect(count).toHaveText("2 of 4");
  await expect(surface.locator('[data-block-id="l9999"]')).toBeInViewport();
  await expect(bar).toBeInViewport();
  await expect(find).toBeFocused();
  await expect.poll(() => highlighted(page, "molat-current-match")).toEqual(["needle"]);
  // Still there once the blocks around it have been drawn at their real height.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
  await expect(surface.locator('[data-block-id="l9999"]')).toBeInViewport();
  await page.keyboard.press("Escape");
  await page.keyboard.type("the ");
  await expect(surface.locator('[data-block-id="l9999"]')).toHaveText("the needle 9999");
});
