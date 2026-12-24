// The document as a Word or PDF file, from the Export menu.
import { readFileSync } from "node:fs";
import type { Download, Page } from "@playwright/test";
import { strFromU8, unzipSync } from "fflate";
import { expect, openWriter, test, waitUntilIdle } from "./fixtures.ts";

const status = (page: Page) => page.locator("#status");
const command = (page: Page, name: string) => page.locator(".command-bar").getByRole("button", { name, exact: true });

async function choose(page: Page, item: string): Promise<void> {
  await command(page, "Export…").click();
  await page.getByRole("menuitem", { name: item, exact: true }).click();
}
async function downloaded(page: Page, item: string): Promise<{ name: string; buffer: Buffer }> {
  const downloading = page.waitForEvent("download");
  await choose(page, item);
  const download = await downloading;
  return { name: download.suggestedFilename(), buffer: readFileSync(await download.path()) };
}

test("Word and PDF have the text without waiting suggestions, and what makes them loads with the first file", async ({ page, inputMode }) => {
  const loaded: string[] = [];
  page.on("request", (request) => loaded.push(request.url()));
  await openWriter(page, inputMode, "&stubDelay=0");
  await page.locator('[data-block-id="notes"]').click();
  await command(page, "Rewrite").click();
  await waitUntilIdle(page);
  await command(page, "Export…").click();
  await page.keyboard.press("Escape");
  const before = loaded.length;

  const word = await downloaded(page, "Download Word");
  expect(word.name).toBe("launch-post-offline-sync.docx");
  await expect(status(page)).toHaveText("Downloaded launch-post-offline-sync.docx. It has your text without the suggestion you haven't accepted.");
  const text = strFromU8(unzipSync(word.buffer)["word/document.xml"]!);
  expect(text).toContain("Launch post: offline sync");
  expect(text).toContain("My notes:");
  expect(text).not.toContain("Put simply");
  expect(loaded.slice(before).filter((url) => url.endsWith(".js"))).not.toHaveLength(0);

  const pdf = await downloaded(page, "Download PDF");
  expect(pdf.name).toBe("launch-post-offline-sync.pdf");
  expect(pdf.buffer.toString("latin1").slice(0, 5)).toBe("%PDF-");
  await expect(status(page)).toHaveText("Downloaded launch-post-offline-sync.pdf. It has your text without the suggestion you haven't accepted.");
});

test("a picture in the document is in the Word file", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  const picture = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [40, 20];
    return canvas.toDataURL("image/png");
  });
  await page.evaluate((src) => {
    const editor = window.molatWriter.controller;
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 2, block: { id: "photo", type: "image", attrs: { src, alt: "A photo" } } }], actor: editor.actor });
  }, picture);
  const files = unzipSync((await downloaded(page, "Download Word")).buffer);
  expect(Object.keys(files).filter((name) => name.startsWith("word/media/"))).toHaveLength(1);
});

test("without a network the status line says that the file could not be made, and the next press works", async ({ page, context, inputMode }) => {
  await openWriter(page, inputMode);
  await context.setOffline(true);
  await choose(page, "Download PDF");
  await expect(status(page)).toHaveText("launch-post-offline-sync.pdf could not be made. Try again.");
  await context.setOffline(false);
  const word = await downloaded(page, "Download PDF");
  expect(word.name).toBe("launch-post-offline-sync.pdf");
});

test("on a slow connection a second format chosen while the first is still loading comes too, and one chosen twice comes once", async ({ page, inputMode }) => {
  let letThrough = (): void => {};
  const isLetThrough = new Promise<void>((resolve) => (letThrough = resolve));
  await page.route(/document-file/, async (route) => (await isLetThrough, await route.continue()));
  await openWriter(page, inputMode);
  const names: string[] = [];
  page.on("download", (download) => names.push(download.suggestedFilename()));
  for (const [item, extension] of [["Download Word", "docx"], ["Download Word", "docx"], ["Download PDF", "pdf"]] as const) {
    await choose(page, item);
    await expect(status(page)).toHaveText(`Making launch-post-offline-sync.${extension}…`);
  }
  letThrough();
  await expect.poll(() => [...names].sort()).toEqual(["launch-post-offline-sync.docx", "launch-post-offline-sync.pdf"]);
  await expect(status(page)).toHaveText(/^Downloaded /);
});

test("the status line names the characters the PDF can't show, and Word has them", async ({ page, inputMode }) => {
  await openWriter(page, inputMode);
  await page.locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Łódź → Zürich");
  await downloaded(page, "Download PDF");
  await expect(status(page)).toHaveText("Downloaded launch-post-offline-sync.pdf. The PDF can't show some characters (Ł ź →). Download as Word to keep them.");
  const word = await downloaded(page, "Download Word");
  await expect(status(page)).toHaveText("Downloaded launch-post-offline-sync.docx.");
  expect(strFromU8(unzipSync(word.buffer)["word/document.xml"]!)).toContain("Łódź → Zürich");
});

test("a second press after an edit, while the first file is still being made, gives the newer text once", async ({ page, inputMode }) => {
  let letThrough = (): void => {};
  const isLetThrough = new Promise<void>((resolve) => (letThrough = resolve));
  await page.route(/document-file/, async (route) => (await isLetThrough, await route.continue()));
  await openWriter(page, inputMode);
  const downloads: Download[] = [];
  page.on("download", (download) => downloads.push(download));
  await choose(page, "Download Word");
  await expect(status(page)).toHaveText(/^Making /);
  await page.locator('[data-block-id="notes"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Written meanwhile.");
  await choose(page, "Download Word");
  letThrough();
  await expect(status(page)).toHaveText(/^Downloaded /);
  // The browser can tell of the file a moment after the page does.
  await expect.poll(() => downloads.length).toBeGreaterThan(0);
  expect(strFromU8(unzipSync(readFileSync(await downloads[0]!.path()))["word/document.xml"]!)).toContain("Written meanwhile.");
  expect(downloads).toHaveLength(1);
});
