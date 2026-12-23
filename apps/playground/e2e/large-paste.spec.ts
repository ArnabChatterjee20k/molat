// Long documents pasted from the system clipboard: the formatting stays, it is one undo step, and it is quick.
import type { Page } from "@playwright/test";
import type { Editor } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

test.beforeEach(async ({ context }) => context.grantPermissions(["clipboard-read", "clipboard-write"]));

/** `count` paragraphs as Google Docs copies them: every piece of text with a long style. */
function googleDocsHtml(count: number): string {
  const style = (weight: number) => `font-size:11pt;font-family:Arial,sans-serif;color:#000000;background-color:transparent;font-weight:${weight};font-style:normal;font-variant:normal;text-decoration:none;vertical-align:baseline;white-space:pre;white-space:pre-wrap;`;
  const line = (i: number) => `<p dir="ltr" style="line-height:1.38;margin-top:0pt;margin-bottom:0pt;"><span style="${style(400)}">Line ${i} has </span><span style="${style(700)}">bold text</span></p>`;
  return `<b style="font-weight:normal;" id="docs-internal-guid-1">${Array.from({ length: count }, (_, i) => line(i)).join("")}</b>`;
}

const plainLines = (count: number): string => Array.from({ length: count }, (_, i) => `Line ${i} has bold text`).join("\n");

async function copy(page: Page, text: string, html?: string): Promise<void> {
  await page.evaluate(
    async ([text, html]) => {
      const parts: Record<string, Blob> = { "text/plain": new Blob([text!], { type: "text/plain" }) };
      if (html !== undefined) parts["text/html"] = new Blob([html], { type: "text/html" });
      await navigator.clipboard.write([new ClipboardItem(parts)]);
    },
    [text, html] as const,
  );
}

/** Presses Mod+V and returns the milliseconds the page took to show the paste. */
async function paste(page: Page): Promise<number> {
  await page.evaluate(() => {
    const timed = window as unknown as { pasteTook: Promise<number> };
    timed.pasteTook = new Promise((resolve) =>
      document.addEventListener("paste", () => {
        const start = performance.now();
        requestAnimationFrame(() => setTimeout(() => resolve(performance.now() - start)));
      }, { once: true, capture: true }),
    );
  });
  await page.keyboard.press("ControlOrMeta+v");
  return page.evaluate(() => (window as unknown as { pasteTook: Promise<number> }).pasteTook);
}

type Pane = "a" | "b";

/** What a pane's document holds: its top-level blocks, and how many pieces of bold text the pasted lines have. */
const held = (page: Page, pane: Pane) =>
  page.evaluate((pane) => {
    const { blocks } = window.molatDemo[pane].doc;
    const isPastedBold = (inline: object) => JSON.stringify(inline).includes('"bold text"') && JSON.stringify(inline).includes('"bold"');
    return { blocks: blocks.length, bold: blocks.filter((block) => block.content?.some(isPastedBold)).length };
  }, pane);

async function openDemo(page: Page, inputMode: string): Promise<void> {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.locator("#pane-a [data-block-id]").first().click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
}

test("1,000 paragraphs from Google Docs keep their formatting for both people, and one undo takes them back", async ({ page, inputMode }) => {
  await openDemo(page, inputMode);
  const before = await held(page, "a");
  const html = googleDocsHtml(1000);
  expect(html.length).toBeGreaterThan(262_144);
  await copy(page, plainLines(1000), html);
  const ms = await paste(page);
  test.info().annotations.push({ type: "paste", description: `1,000 paragraphs: ${Math.round(ms)} ms` });
  // It took a minute or more before; a slow runner needs a second or two.
  expect(ms).toBeLessThan(5000);
  for (const pane of ["a", "b"] as const) await expect.poll(() => held(page, pane)).toEqual({ blocks: before.blocks + 999, bold: 1000 });
  await page.keyboard.press("ControlOrMeta+z");
  for (const pane of ["a", "b"] as const) await expect.poll(() => held(page, pane)).toEqual(before);
});

test("3,000 lines of plain text go in at once, and one undo takes them back", async ({ page, inputMode }) => {
  await openDemo(page, inputMode);
  const before = await held(page, "a");
  await copy(page, plainLines(3000));
  const ms = await paste(page);
  test.info().annotations.push({ type: "paste", description: `3,000 lines: ${Math.round(ms)} ms` });
  expect(ms).toBeLessThan(5000);
  for (const pane of ["a", "b"] as const) await expect.poll(() => held(page, pane)).toEqual({ blocks: before.blocks + 2999, bold: 0 });
  await page.keyboard.press("ControlOrMeta+z");
  for (const pane of ["a", "b"] as const) await expect.poll(() => held(page, pane)).toEqual(before);
});

test("in suggestion mode a long paste is suggested, and one undo takes it back", async ({ page, inputMode }) => {
  await page.goto(`/suggestions.html?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatSuggestions);
  await page.locator('[data-block-id="last"]').click();
  await page.keyboard.press("End");
  const doc = () => page.evaluate(() => JSON.stringify(window.molatSuggestions.controller.doc));
  await page.evaluate(() => void (window.molatSuggestions.controller as Editor).run("setSuggesting", { on: true }));
  const suggestedBlocks = () => page.evaluate(() => window.molatSuggestions.controller.doc.blocks.filter((block) => block.suggestion).length);
  const before = await doc();
  const suggestedBefore = await suggestedBlocks();
  await copy(page, plainLines(1000), googleDocsHtml(1000));
  expect(await paste(page)).toBeLessThan(5000);
  const after = await doc();
  expect(await suggestedBlocks()).toBe(suggestedBefore + 999);
  expect(after.match(/"bold text"/g)).toHaveLength(1000);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(doc).toBe(before);
});

test("a paste too large to keep its formatting says so where it can be seen, until the next edit", async ({ page, inputMode }) => {
  await openDemo(page, inputMode);
  const notice = page.locator("#pane-a .molat-paste-notice");
  await expect(notice).toBeEmpty();
  await copy(page, "deep", `${"<div>".repeat(250)}<b>deep</b>${"</div>".repeat(250)}`);
  await paste(page);
  await expect(notice).toContainText("pasted as plain text");
  await expect(notice).toBeInViewport();
  await page.keyboard.type("x");
  await expect(notice).toBeEmpty();
});
