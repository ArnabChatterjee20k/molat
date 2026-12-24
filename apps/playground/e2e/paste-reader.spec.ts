// What reads pasted HTML loads when the caret first goes in an editor. A paste before it is there waits for it.
import type { Page, Route } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const reader = /\/_app\/paste-html-[^/]+\.js$/;
const line = (page: Page) => page.locator('#pane-a [data-block-id="start"]');
const notice = (page: Page) => page.locator("#pane-a .molat-paste-notice");

/** Clicks at the end of the line "Start writing here: ". */
async function goToLine(page: Page): Promise<void> {
  await line(page).click();
  await page.keyboard.press("End");
}

/** Pastes as the browser would, with this on the clipboard. */
const paste = (page: Page, data: Record<string, string>) =>
  page.evaluate((data) => {
    const clipboardData = new DataTransfer();
    for (const [type, value] of Object.entries(data)) clipboardData.setData(type, value);
    document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, data);

/** The lines of the document from "Start writing here: " on, up to the callout. */
const lines = (page: Page) =>
  page.evaluate(() => {
    const { blocks } = window.molatDemo.a.doc;
    const text = (block: (typeof blocks)[number]): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("") + (block.children ?? []).map(text).join("/");
    return blocks.slice(blocks.findIndex(({ id }) => id === "start"), blocks.findIndex(({ id }) => id === "note")).map((block) => `${block.type}: ${text(block)}`);
  });

test("opening the page doesn't load it, the first click in the text does, and a paste then goes in at once", async ({ page, inputMode }) => {
  const asked: string[] = [];
  page.on("request", (request) => void (reader.test(request.url()) && asked.push(request.url())));
  await page.goto(`/?input=${inputMode}`);
  await expect(line(page)).toBeVisible();
  await page.waitForLoadState("networkidle");
  expect(asked).toEqual([]);
  const loaded = page.waitForResponse(reader);
  await goToLine(page);
  await (await loaded).finished();
  await expect(async () => {
    const isThere = await page.evaluate(() => {
      const { length } = window.molatDemo.a.doc.blocks;
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/html", "<ul><li>one</li></ul>");
      document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
      const isPasted = window.molatDemo.a.doc.blocks.length > length;
      window.molatDemo.a.command("undo");
      return isPasted;
    });
    expect(isThere).toBe(true);
  }).toPass();
  expect(asked).not.toEqual([]);
});

test("a paste that comes first waits, and stays before what is typed after it", async ({ page, inputMode }) => {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(reader, async (route: Route) => {
    await released;
    await route.continue();
  });
  await page.goto(`/?input=${inputMode}`);
  await goToLine(page);
  await paste(page, { "text/html": "<p>one <b>two</b></p><ul><li>three</li></ul><p>four</p>", "text/plain": "plain" });
  await page.keyboard.type("typed");
  expect(await lines(page)).toEqual(["paragraph: Start writing here: typed"]);
  release();
  await expect.poll(() => lines(page)).toEqual(["paragraph: Start writing here: one two", "bullet_list: three", "paragraph: fourtyped"]);
  // The caret is still where the typing was.
  await page.keyboard.type("!");
  expect((await lines(page)).at(-1)).toBe("paragraph: fourtyped!");
  await expect(notice(page)).toHaveText("");
});

test("when it can't be loaded the plain text goes in and the page says so; the next paste tries again", async ({ page, inputMode }) => {
  await page.route(reader, (route) => route.abort());
  await page.goto(`/?input=${inputMode}`);
  await goToLine(page);
  await paste(page, { "text/html": "<ul><li>one</li></ul>", "text/plain": "- one" });
  await expect(notice(page)).toHaveText("The formatting of what you pasted couldn't be loaded, so it was pasted as plain text. To keep the formatting, undo and paste it again.");
  expect(await lines(page)).toEqual(["paragraph: Start writing here: - one"]);
  await page.keyboard.press("ControlOrMeta+z");
  expect(await lines(page)).toEqual(["paragraph: Start writing here: "]);

  await paste(page, { "text/html": "<ul><li>one</li></ul>" });
  await expect(notice(page)).toHaveText("What reads this kind of content couldn't be loaded, so nothing was pasted. Paste it again.");
  expect(await lines(page)).toEqual(["paragraph: Start writing here: "]);

  await page.unroute(reader);
  await paste(page, { "text/html": "<ul><li>one</li></ul>" });
  await expect.poll(() => lines(page)).toEqual(["paragraph: Start writing here: ", "bullet_list: one"]);
});

test("when loading hangs, the plain text goes in after a moment and the page says so, and the reader coming later adds nothing", async ({ page, inputMode }) => {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(reader, async (route: Route) => {
    await released;
    await route.continue();
  });
  await page.goto(`/?input=${inputMode}`);
  await goToLine(page);
  await paste(page, { "text/html": "<ul><li>one</li></ul>", "text/plain": "- one" });
  await expect(notice(page)).toHaveText(/^The formatting of what you pasted couldn't be loaded/);
  expect(await lines(page)).toEqual(["paragraph: Start writing here: - one"]);
  const loaded = page.waitForResponse(reader);
  release();
  await (await loaded).finished();
  // It is there once a paste goes in as a list.
  await page.keyboard.press("ControlOrMeta+z");
  await paste(page, { "text/html": "<ul><li>two</li></ul>" });
  await expect.poll(() => lines(page)).toEqual(["paragraph: Start writing here: ", "bullet_list: two"]);
});
