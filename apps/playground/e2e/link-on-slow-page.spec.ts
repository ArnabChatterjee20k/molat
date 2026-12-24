// Links and marks on a slow page, for someone who doesn't wait for it: each frame comes half a second late, or the
// page is busy while words are selected, a button is pressed and an address is typed, and hears of it all at once.
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const text = (page: Page) => page.locator('#pane-a [data-block-id="start"]');
const toolbarButton = (page: Page, name: string) => page.locator("section.pane:has(#pane-a) molat-toolbar").getByRole("button", { name, exact: true });

/** Selects the word "writing" in Ana's text, or puts the caret in it, in the model and the page. */
async function selectWord(page: Page, isCaret = false): Promise<void> {
  await page.evaluate((isCaret) => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const [anchor, head] = [{ blockId: "start", offset: isCaret ? 9 : 6 }, { blockId: "start", offset: isCaret ? 9 : 13 }];
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor, head } });
  }, isCaret);
}

/** Makes every frame asked for from here on come late. */
const slowDown = (page: Page) =>
  page.evaluate(() => {
    const frame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (draw) => setTimeout(() => frame(draw), 500) as unknown as number;
    window.cancelAnimationFrame = (id) => clearTimeout(id);
  });

async function expectLink(page: Page, href: string): Promise<void> {
  await expect(text(page).locator("a")).toHaveText("writing");
  await expect(text(page).locator("a")).toHaveAttribute("href", href);
  await expect(text(page)).toHaveText("Start writing here:");
  await expect(page.locator("#pane-a .molat-editor-surface")).toBeFocused();
}

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

test("an address typed right after Mod+K links the selected words, and doesn't replace them", async ({ page }) => {
  await selectWord(page);
  await slowDown(page);
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.type("example.com");
  await page.keyboard.press("Enter");
  await expectLink(page, "https://example.com");
});

test("an address typed right after the Link button was pressed with the keyboard links the selected words", async ({ page }) => {
  await selectWord(page);
  await toolbarButton(page, "Link").focus();
  await slowDown(page);
  await page.keyboard.press("Enter");
  await page.keyboard.type("example.com");
  await page.keyboard.press("Enter");
  await expectLink(page, "https://example.com");
});

test("an address typed right after the Link button was clicked links the selected words", async ({ page }) => {
  await selectWord(page);
  await toolbarButton(page, "Link").scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await toolbarButton(page, "Link").boundingBox())!;
  await slowDown(page);
  await page.mouse.click(x + width / 2, y + height / 2);
  await page.keyboard.type("example.com");
  await page.keyboard.press("Enter");
  await expectLink(page, "https://example.com");
});

test("Mod+K in a link replaces its address, before its preview has been drawn", async ({ page }) => {
  await selectWord(page);
  await page.evaluate(() => window.molatDemo.a.run("setMark", { type: "link", attrs: { href: "https://example.com/old" } }));
  await selectWord(page, true);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Home");
  await slowDown(page);
  // The caret goes back in the link, and the key comes at once.
  for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("example.com/new");
  await page.keyboard.press("Enter");
  await expectLink(page, "https://example.com/new");
});

type Point = readonly [number, number];

/** The middle of a stretch of the paragraph's text on screen. */
const placeOf = (page: Page, from: number, to: number): Promise<Point> =>
  text(page).evaluate((element, [from, to]) => {
    const range = document.createRange();
    const node = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!;
    range.setStart(node, from);
    range.setEnd(node, to);
    const { x, y, width, height } = range.getBoundingClientRect();
    return [x + width / 2, y + height / 2] as const;
  }, [from, to] as const);

/**
 * Keeps the page busy, and meanwhile double-clicks at `word`, clicks at `button` (or presses Mod+K) and types `address`
 * and Enter. The browser holds it all back until the page is free, in the order a person did it.
 */
async function hurry(page: Page, word: Point, button: Point | "Mod+K", address = ""): Promise<void> {
  const browser = await page.context().newCDPSession(page);
  const sent: Promise<unknown>[] = [];
  const press = ([x, y]: Point, clickCount: number) => {
    for (const type of ["mousePressed", "mouseReleased"] as const) sent.push(browser.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount }));
  };
  const key = (key: string, windowsVirtualKeyCode: number, options: { text?: string; code?: string; modifiers?: number } = {}) => {
    sent.push(browser.send("Input.dispatchKeyEvent", { type: options.text ? "keyDown" : "rawKeyDown", key, windowsVirtualKeyCode, ...options }));
    sent.push(browser.send("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode }));
  };
  await page.evaluate(
    () =>
      new Promise<void>((started) => {
        setTimeout(() => {
          for (const end = performance.now() + 700; performance.now() < end; );
        }, 20);
        started();
      }),
  );
  // Once the page is busy, which it can't tell anyone.
  await new Promise((resolve) => setTimeout(resolve, 80));
  press(word, 1);
  press(word, 2);
  if (button === "Mod+K") key("k", 75, { code: "KeyK", modifiers: process.platform === "darwin" ? 4 : 2 });
  else press(button, 1);
  for (const letter of address) key(letter, letter === "." ? 190 : letter.toUpperCase().charCodeAt(0), { text: letter });
  if (address) key("Enter", 13, { text: "\r" });
  await Promise.all(sent);
}

/** Puts the caret in the first word, or selects it, then scrolls so that the paragraph and `button` are both on screen. */
async function start(page: Page, isSelected: boolean, button: string): Promise<{ word: Point; button: Point }> {
  await text(page).evaluate((element) => element.scrollIntoView({ block: "center" }));
  const first = await placeOf(page, 0, 5);
  await (isSelected ? page.mouse.dblclick(...first) : page.mouse.click(...first));
  const head = () => page.evaluate(() => { const { selection } = window.molatDemo.a; return selection.kind === "text" && selection.head.blockId === "start" && selection.head.offset > 0; });
  await expect.poll(head).toBe(true);
  await toolbarButton(page, button).scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await toolbarButton(page, button).boundingBox())!;
  return { word: await placeOf(page, 6, 13), button: [x + width / 2, y + height / 2] };
}

for (const [before, isSelected] of [["another word was selected", true], ["only a caret was there", false]] as const) {
  test(`on a busy page, the Link button links the word just selected when ${before}`, async ({ page }) => {
    const at = await start(page, isSelected, "Link");
    await hurry(page, at.word, at.button, "example.com");
    await expectLink(page, "https://example.com");
  });

  test(`on a busy page, Mod+K links the word just selected when ${before}`, async ({ page }) => {
    const { word } = await start(page, isSelected, "Link");
    await hurry(page, word, "Mod+K", "example.com");
    await expectLink(page, "https://example.com");
  });
}

test("on a busy page, the Bold button makes the word just selected bold, not the one before", async ({ page }) => {
  const at = await start(page, true, "Bold");
  await hurry(page, at.word, at.button);
  await expect(text(page).locator("strong")).toHaveText("writing");
  await expect(text(page)).toHaveText("Start writing here:");
});
