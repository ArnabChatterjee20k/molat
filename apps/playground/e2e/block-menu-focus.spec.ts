// Where the keys go once the options menu of a video, a sound, a file or a picture has closed: back to the text, with the
// same block selected. With the focus on nothing, Chrome's Ctrl+A takes the whole document, and typing replaces it (#1247).
import type { Locator, Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const kinds = {
  video: { type: "video_player", attrs: { src: "/dusk.webm" } },
  sound: { type: "audio_player", attrs: { src: "/chime.mp3" } },
  file: { type: "file_download", attrs: { src: "/packing-list.txt", name: "List" } },
  picture: { type: "image", attrs: { src: pixel, alt: "A picture", width: 240, height: 160 } },
} satisfies Record<string, Omit<Block, "id">>;
/** The entries that open a field, which Escape leaves. */
const withField = ["Add caption", "Alt text", "Resize", "Rename", "Replace"];

/** Opens the demo with one line of text, the block and another line, and selects the block with a key. */
async function openWith(page: Page, inputMode: string, kind: keyof typeof kinds): Promise<void> {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate((json) => {
    const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
    const blocks = [line("above", "Above"), { id: "x", ...(JSON.parse(json) as Omit<Block, "id">) }, line("below", "Below")];
    const editor = window.molatDemo.a;
    const old = editor.doc.blocks.map((block) => block.id);
    const replaced = editor.apply({
      ops: [...blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })), ...old.map((blockId) => ({ type: "remove_block" as const, blockId }))],
      actor: editor.actor,
      addToHistory: false,
    });
    if (!replaced.ok) throw new Error(replaced.error.message);
  }, JSON.stringify(kinds[kind]));
  await page.locator('#pane-a [data-block-id="above"]').click();
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowRight");
  await expect(menuButton(page)).toBeVisible();
}

const menuButton = (page: Page) => page.locator("section.pane:has(#pane-a) .molat-block-menu-button");
const entries = (page: Page) => page.locator('[role="menuitem"], [role="menuitemradio"]').locator("visible=true");

const outline = (page: Page): Promise<string[]> =>
  page.evaluate(() => window.molatDemo.a.doc.blocks.map((block) => (block.content ? block.content.map((inline) => ("text" in inline ? inline.text : "")).join("") : `<${block.type}>`)));

/** Expects the focus in the text with the block selected, also on the page, and that typing replaces it and nothing else. */
async function expectKeysActOnBlock(page: Page, kind: keyof typeof kinds, after: string): Promise<void> {
  await expect(page.locator("#pane-a .molat-view"), after).toBeFocused();
  expect(await page.evaluate(() => window.molatDemo.a.selection), after).toEqual({ kind: "blocks", blockIds: ["x"] });
  await expect(page.locator("#pane-a .molat-selected"), after).toHaveAttribute("data-block-id", "x");
  await page.keyboard.type("Q");
  expect(await outline(page), after).toEqual(["Above", "Q", "Below"]);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await outline(page), after).toEqual(["Above", `<${kinds[kind].type}>`, "Below"]);
  await expect(menuButton(page), after).toBeVisible();
}

for (const kind of Object.keys(kinds) as (keyof typeof kinds)[]) {
  for (const how of ["the mouse", "the keyboard"]) {
    test(`every entry of a ${kind}'s menu, opened with ${how}, gives the focus back to the text`, async ({ page, inputMode }) => {
      test.slow();
      await openWith(page, inputMode, kind);
      const open = async () => {
        if (how === "the mouse") await menuButton(page).click();
        else await page.keyboard.press("Alt+F10");
        await expect(entries(page).first()).toBeVisible();
      };
      await open();
      const names = (await entries(page).allTextContents()).map((name) => name.trim());
      expect(names.length).toBeGreaterThan(3);
      await page.keyboard.press("Escape");
      await expectKeysActOnBlock(page, kind, "Escape");

      for (const name of names.filter((name) => !name.startsWith("Remove"))) {
        await open();
        if (how === "the mouse") await entries(page).filter({ hasText: name }).click();
        else {
          await page.keyboard.type(name.toLowerCase());
          await expect(page.locator(":focus")).toHaveText(name);
          await page.keyboard.press("Enter");
        }
        if (withField.includes(name)) {
          await expect(page.locator("input:focus, textarea:focus, [role=slider]:focus"), name).toBeVisible();
          await page.keyboard.press("Escape");
        }
        await expect(entries(page)).toHaveCount(0);
        await expectKeysActOnBlock(page, kind, name);
      }

      await open();
      await entries(page).filter({ hasText: "Remove" }).click();
      await expect(page.locator("#pane-a .molat-view")).toBeFocused();
      expect(await outline(page)).toEqual(["Above", "Below"]);
    });
  }
}

test("closing the menu without a choice gives the focus back to the text", async ({ page, inputMode }) => {
  await openWith(page, inputMode, "video");
  await menuButton(page).click();
  await expect(entries(page).first()).toBeVisible();
  await menuButton(page).click();
  await expect(entries(page)).toHaveCount(0);
  await expectKeysActOnBlock(page, "video", "the button again");
  await menuButton(page).click();
});

/** What is clicked while the menu is open, and where "hello" then goes: a line of the text, or the field. */
const places: Record<string, { click(page: Page): Promise<void>; typed: string }> = {
  "the line above": { click: (page) => atStart(page.locator('#pane-a [data-block-id="above"]')), typed: "helloAbove" },
  "the line below": { click: (page) => atStart(page.locator('#pane-a [data-block-id="below"]')), typed: "helloBelow" },
  "a field of the page": { click: (page) => page.getByRole("textbox", { name: "Page title" }).click(), typed: "Page title" },
  "the find bar's field": { click: (page) => findField(page).click({ position: { x: 20, y: 8 } }), typed: "Find" },
  "a second editor": { click: (page) => atStart(page.locator('#pane-b [data-block-id="above"]')), typed: "helloAbove" },
  "the empty page": { click: (page) => page.mouse.click(4, 400), typed: "helloBelow" },
};
const atStart = (line: Locator) => line.click({ position: { x: 1, y: 8 } });
const findField = (page: Page) => page.locator("section.pane:has(#pane-a) molat-find-bar input").first();

for (const [place, { click, typed }] of Object.entries(places)) {
  test(`with a picture's menu open, a click on ${place} counts: typing goes on there and the picture stays`, async ({ page, inputMode }) => {
    await openWith(page, inputMode, "picture");
    await page.evaluate(() => {
      const title = document.createElement("input");
      title.setAttribute("aria-label", "Page title");
      document.body.prepend(title);
    });
    if (place.startsWith("the find bar")) {
      await page.keyboard.press("ControlOrMeta+f");
      await expect(findField(page)).toBeFocused();
      await page.locator('#pane-a [data-block-id="x"] img').click({ position: { x: 20, y: 80 } });
    }
    await menuButton(page).click();
    await expect(entries(page).first()).toBeVisible();
    await click(page);
    await expect(entries(page)).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.activeElement !== document.body)).toBe(true);
    await page.keyboard.type("hello");
    const before = ["Above", "<image>", "Below"];
    if (typed === "Page title" || typed === "Find") {
      await expect(typed === "Find" ? findField(page) : page.getByRole("textbox", { name: typed })).toHaveValue("hello");
      expect(await outline(page)).toEqual(before);
      return;
    }
    expect(await outline(page)).toEqual(before.map((text) => (typed === `hello${text}` ? typed : text)));
    await page.keyboard.press("ControlOrMeta+z");
    expect(await outline(page)).toEqual(before);
  });
}

test("with a picture's menu open, a click on another picture selects that one", async ({ page, inputMode }) => {
  await openWith(page, inputMode, "picture");
  await page.evaluate((json) => {
    const editor = window.molatDemo.a;
    const added = editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 3, block: { id: "y", ...(JSON.parse(json) as Omit<Block, "id">) } }], actor: editor.actor, addToHistory: false });
    if (!added.ok) throw new Error(added.error.message);
  }, JSON.stringify(kinds.picture));
  await menuButton(page).click();
  await expect(entries(page).first()).toBeVisible();
  await page.locator('#pane-a [data-block-id="y"] img').click({ position: { x: 20, y: 140 } });
  await expect(entries(page)).toHaveCount(0);
  await expect(page.locator("#pane-a .molat-view")).toBeFocused();
  expect(await page.evaluate(() => window.molatDemo.a.selection)).toEqual({ kind: "blocks", blockIds: ["y"] });
});

test("a click on the empty page with a menu open puts the caret in the last line when the picture ends the document, and in no hidden one", async ({ page, inputMode }) => {
  await openWith(page, inputMode, "picture");
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
    const toggle: Block = { id: "toggle", type: "toggle", children: [line("title", "Title"), line("hidden", "Hidden")] };
    const changed = editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: toggle }, { type: "remove_block", blockId: "below" }], actor: editor.actor, addToHistory: false });
    if (!changed.ok) throw new Error(changed.error.message);
  });
  await page.locator("#pane-a .molat-toggle-button").click();
  await expect(page.locator('#pane-a [data-block-id="hidden"]')).toBeHidden();
  await page.locator('#pane-a [data-block-id="x"] img').click({ position: { x: 20, y: 80 } });
  await menuButton(page).click();
  await expect(entries(page).first()).toBeVisible();
  await page.mouse.click(4, 400);
  await expect.poll(() => page.evaluate(() => window.molatDemo.a.selection)).toEqual({ kind: "text", anchor: { blockId: "title", offset: 5 }, head: { blockId: "title", offset: 5 } });
  await expect(page.locator("#pane-a .molat-view")).toBeFocused();
});

test("a click on the page out of an open field leaves the document alone at Ctrl+A and a letter", async ({ page, inputMode }) => {
  await openWith(page, inputMode, "picture");
  for (const name of ["Alt text", "Replace"]) {
    await menuButton(page).click();
    await entries(page).filter({ hasText: name }).click();
    await expect(page.locator("input:focus")).toBeVisible();
    await page.mouse.click(4, 400);
    await expect(page.locator("input:focus")).toHaveCount(0);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Q");
    expect(await outline(page), name).toEqual(["Above", "<image>", "Below"]);
  }
});

test("keys go to the text at once while what plays the video is still loading", async ({ page, inputMode }) => {
  let load = () => {};
  const loaded = new Promise<void>((done) => (load = done));
  await page.route(/image-tools/, async (route) => {
    await loaded;
    await route.continue();
  });
  await openWith(page, inputMode, "video");
  await menuButton(page).click();
  await entries(page).filter({ hasText: "Play or pause" }).click();
  await expect(entries(page)).toHaveCount(0);
  await expect(page.locator("#pane-a .molat-view")).toBeFocused();
  load();
  await expect.poll(() => page.locator("#pane-a video").evaluate((video: HTMLVideoElement) => video.paused)).toBe(false);
  await expectKeysActOnBlock(page, "video", "Play or pause");
});

/** After a press on the empty page: the caret is in the line below, and typing goes there. */
async function expectTypingBelow(page: Page): Promise<void> {
  await expect(page.locator("#pane-a .molat-view")).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.molatDemo.a.selection)).toEqual({ kind: "text", anchor: { blockId: "below", offset: 0 }, head: { blockId: "below", offset: 0 } });
  await page.keyboard.type("hello");
  expect(await outline(page)).toEqual(["Above", "<image>", "helloBelow"]);
}

test("a click on the empty page counts too when it comes before the menu has taken the focus", async ({ page, inputMode }) => {
  await openWith(page, inputMode, "picture");
  await expect(menuButton(page)).toBeVisible();
  const button = (await menuButton(page).boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const send = (type: "mousePressed" | "mouseReleased", x: number, y: number) => cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  const [x, y] = [button.x + button.width / 2, button.y + button.height / 2];
  await page.mouse.move(x, y);
  // The page is busy while both clicks come in, so nothing runs between them.
  await page.evaluate(() => void setTimeout(() => {
    const end = performance.now() + 150;
    while (performance.now() < end);
  }, 10));
  await Promise.all([send("mousePressed", x, y), send("mouseReleased", x, y), send("mousePressed", 4, 400), send("mouseReleased", 4, 400)]);
  await expect(entries(page)).toHaveCount(0);
  await expectTypingBelow(page);
});

test.describe("with a finger", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("a tap on the empty page with a menu open counts too", async ({ page, inputMode }) => {
    await openWith(page, inputMode, "picture");
    await menuButton(page).tap();
    await expect(entries(page).first()).toBeVisible();
    await page.touchscreen.tap(2, 5);
    await expect(entries(page)).toHaveCount(0);
    await expectTypingBelow(page);
  });
});
