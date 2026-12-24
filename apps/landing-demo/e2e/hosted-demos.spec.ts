import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, openDemo, surfaceOf, test } from "./fixtures.ts";

/** Collects the site's own files that didn't load, which is what a path that only works from the root causes. */
function missingFiles(page: Page): string[] {
  const missing: string[] = [];
  page.on("response", (response) => void (new URL(response.url()).hostname === "localhost" && response.status() >= 400 && missing.push(response.url())));
  page.on("pageerror", (error) => missing.push(String(error)));
  return missing;
}

test("the landing page's demo runs from a subfolder", async ({ page, inputMode }) => {
  const missing = missingFiles(page);
  await openDemo(page, inputMode);
  const title = surfaceOf(page).locator('[data-block-id="h1"]');
  await title.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" typed");
  await expect(title).toHaveText("Q3 launch plan typed");
  expect(missing).toEqual([]);
});

test("Molat Writer runs from a subfolder, reached from the landing page", async ({ page }) => {
  const missing = missingFiles(page);
  await page.goto("");
  await page.getByRole("link", { name: "Try Molat Writer" }).first().click();
  const notes = page.locator('[data-block-id="notes"]');
  await notes.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" typed");
  await expect(notes).toHaveText("My notes: typed");
  expect(missing).toEqual([]);
});

test("the playground runs from a subfolder, reached from the landing page, and links back to the writer", async ({ page }) => {
  const missing = missingFiles(page);
  await page.goto("");
  await page.getByRole("link", { name: "Open the playground" }).click();
  await page.locator('#pane-a [data-block-id="start"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type("typed by Ana");
  await expect(page.locator('#pane-b [data-block-id="start"]')).toContainText("typed by Ana");
  await page.evaluate(() => navigator.serviceWorker.ready);
  expect(missing).toEqual([]);
  await page.getByRole("link", { name: "Live demo: Molat Writer" }).click();
  await expect(page).toHaveTitle("Molat Writer");
});

test("the playground's other pages open from the hosted copy, and embeds says it has no molat-server", async ({ page }) => {
  const missing = missingFiles(page);
  for (const [name, ready] of [["suggestions", ".molat-editor-surface"], ["editing", "[data-block-id]"], ["offline", "[data-block-id]"], ["presentation", "#present"]] as const) {
    await page.goto("playground/");
    await page.locator("header").getByRole("link", { name, exact: true }).click();
    await expect(page.locator(ready).first()).toBeVisible();
  }
  const presenter = page.waitForEvent("popup");
  await page.getByRole("link", { name: "Open the presenter view" }).click();
  await expect(await presenter).toHaveURL(/\/molat\/playground\/presenter\.html$/);
  await page.locator("header").getByRole("link", { name: "demo" }).click();
  await expect(page).toHaveURL(/\/molat\/playground\/$/);
  await page.goto("playground/embeds.html");
  await expect(page.locator("#no-server")).toBeVisible();
  await expect(page.locator("molat-embed")).toHaveCount(4);
  expect(missing).toEqual([]);
});

test("every download button of the playground saves its file from the hosted copy (#994)", async ({ page }) => {
  const missing = missingFiles(page);
  for (const [path, button, file, start] of [
    ["playground/", "Word (.docx)", "document.docx", "PK"],
    ["playground/", "PDF", "document.pdf", "%PDF"],
    ["playground/", "OpenDocument (.odt)", "document.odt", "PK"],
    ["playground/", "E-book (.epub)", "document.epub", "PK"],
    ["playground/present.html", "Download PDF", "deck.pdf", "%PDF"],
    ["playground/present.html", "Download PPTX", "deck.pptx", "PK"],
  ] as const) {
    await page.goto(path);
    const download = page.waitForEvent("download", { timeout: 10_000 });
    const menu = page.getByRole("button", { name: "Download", exact: true });
    if (path === "playground/") await menu.click();
    await page.getByRole(path === "playground/" ? "menuitem" : "button", { name: button, exact: true }).click();
    // The page's errors say more than a download that never came.
    const saved = await download.catch(() => null);
    expect(missing, button).toEqual([]);
    expect(saved?.suggestedFilename()).toBe(file);
    expect(readFileSync(await saved!.path(), "latin1").slice(0, start.length)).toBe(start);
  }
});

test("a download that can't be made says so, and works when pressed again", async ({ page }) => {
  await page.goto("playground/present.html");
  // As without a network: the converter is a file of its own, loaded on the press.
  const converter = /\/_app\/[^/]+\.js$/;
  await page.route(converter, (route) => route.abort());
  const button = page.getByRole("button", { name: "Download PPTX", exact: true });
  await button.click();
  await expect(page.getByRole("status").filter({ hasText: "deck.pptx" })).toHaveText("deck.pptx could not be made. Try again.");
  await page.unroute(converter);
  const download = page.waitForEvent("download");
  await button.click();
  expect((await download).suggestedFilename()).toBe("deck.pptx");
  await expect(page.locator("#file-status")).toHaveText("");
});

test.describe("before the service worker has kept a copy", () => {
  test.use({ serviceWorkers: "block" });

  test("Open ODT says so when its reader can't be loaded", async ({ page }) => {
    await page.goto("playground/");
    await page.route(/\/_app\/[^/]+\.js$/, (route) => route.abort());
    await page.locator("#odt-file").setInputFiles({ name: "notes.odt", mimeType: "application/vnd.oasis.opendocument.text", buffer: Buffer.from("PK") });
    await expect(page.locator("#file-status")).toHaveText("notes.odt could not be opened.");
  });
});

test("the copy button copies the setup prompt, and the files agents read are served next to the pages", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const prompt = readFileSync(join(import.meta.dirname, "../../../docs/agents.md"), "utf8");
  await page.goto("");
  await page.getByRole("button", { name: "Copy setup prompt" }).first().click();
  await expect(page.getByText("Copied, paste it into your agent")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(prompt);

  const text = async (path: string): Promise<string> => (await page.request.get(path)).text();
  expect(await text("agents.md")).toBe(prompt);
  expect(await text("llms.txt")).toMatch(/^# Molat\n/);
  expect(await text("setup.md")).toMatch(/^# Set up Molat\n/);
  await page.goto("docs/quick-start.html");
  const copy = await page.locator('link[type="text/markdown"]').evaluate((link: HTMLLinkElement) => link.href);
  expect(await text(copy)).toMatch(/^# Quick start\n/);
});
