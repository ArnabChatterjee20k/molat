// Where the keys go once the options menu of a video, a sound, a file or a picture has closed: back to the text, with the
// same block selected. With the focus on nothing, Chrome's Ctrl+A takes the whole document, and typing replaces it (#1247).
import type { Page } from "@playwright/test";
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
  await expect(entries(page).first()).toBeVisible();
  await page.mouse.click(4, 400);
  await expect(entries(page)).toHaveCount(0);
  await expectKeysActOnBlock(page, "video", "a click beside it");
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
