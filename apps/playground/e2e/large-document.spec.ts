// A large document draws only the blocks near the viewport before its first paint (#515), and the rest
// as they come near: select-all and copy must still return the whole text, and scrolling must find real blocks.
import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures.ts";

const BLOCKS = 100_000;

async function openLarge(page: Page, inputMode: string): Promise<void> {
  await page.goto(`/bench.html?input=${inputMode}&blocks=${BLOCKS}`);
  await page.waitForFunction(() => !!window.bench && window.bench.mount.paintedAt > 0, undefined, { timeout: 60_000 });
}

/** Milliseconds from `startedAt` (the page's clock) to the frame after the next one. */
function nextFrames(page: Page, startedAt: number): Promise<number> {
  return page.evaluate(
    (start) => new Promise<number>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(Math.round(performance.now() - start))))),
    startedAt,
  );
}

test.describe("a large document", () => {
  test.setTimeout(120_000);

  test("paints before every block is drawn", async ({ page, inputMode }) => {
    await openLarge(page, inputMode);
    const atPaint = await page.evaluate(() => ({ ...window.bench.mount, mode: window.bench.view.inputMode }));
    expect(atPaint.mode).toBe(inputMode);
    test.info().annotations.push({
      type: "first paint",
      description: `${Math.round(atPaint.paintedAt)} ms after navigation start, ${atPaint.blocksDrawnAtPaint} of ${BLOCKS} blocks drawn (mount view ${Math.round(atPaint.mountView)} ms)`,
    });
    expect(atPaint.blocksDrawnAtPaint).toBeGreaterThan(0);
    expect(atPaint.blocksDrawnAtPaint).toBeLessThan(BLOCKS / 20);
  });

  test("select-all and copy return the whole text, though most blocks are not drawn", async ({ page, context, inputMode, browserName }) => {
    test.skip(browserName !== "chromium", "Only Chromium lets tests read the system clipboard");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await openLarge(page, inputMode);
    const startedAt = await page.evaluate(() => {
      window.bench.view.focus();
      return performance.now();
    });
    await page.keyboard.press("ControlOrMeta+a");
    const selectAllMs = await nextFrames(page, startedAt);
    const placeholders = await page.evaluate(() => document.querySelectorAll("#editor [data-molat-deferred]").length);
    expect(placeholders).toBeGreaterThan(0);
    const copyStartedAt = Date.now();
    await page.keyboard.press("ControlOrMeta+c");
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    const copyMs = Date.now() - copyStartedAt;
    const timing = `select-all ${selectAllMs} ms to the next frames, copy and clipboard read ${copyMs} ms, ${placeholders} placeholders left (${inputMode})`;
    test.info().annotations.push({ type: "select-all and copy", description: timing });
    console.log(timing);
    const expected = await page.evaluate(() => window.bench.editor.doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")));
    expect(expected).toHaveLength(BLOCKS);
    const copiedLines = copied.split(/\n+/).filter((line) => line !== "");
    expect(copiedLines.length).toBe(BLOCKS);
    expect(copiedLines).toEqual(expected);
  });

  test("draws the blocks where it is scrolled to, with the caret in the editor", async ({ page, inputMode }) => {
    await openLarge(page, inputMode);
    const startedAt = await page.evaluate(() => {
      window.bench.view.focus();
      window.scrollTo(0, document.documentElement.scrollHeight / 2);
      return performance.now();
    });
    // Across the viewport there are drawn blocks and no placeholder.
    await page.waitForFunction(() => {
      const hits = [0.2, 0.35, 0.5, 0.65, 0.8].map((y) => document.elementFromPoint(window.innerWidth / 2, window.innerHeight * y));
      return hits.some((hit) => !!hit?.closest("#editor [data-block-id]")) && !hits.some((hit) => !!hit?.closest("[data-molat-deferred]"));
    }, undefined, { timeout: 10_000 });
    const drawnMs = await nextFrames(page, startedAt);
    const timing = `the middle of ${BLOCKS} blocks drawn within ${drawnMs} ms of scrolling there (${inputMode})`;
    test.info().annotations.push({ type: "scroll", description: timing });
    console.log(timing);
  });
});
