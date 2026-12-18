// A large document draws only the blocks near the viewport before its first paint (#515), and the rest
// later: select-all and copy must still return the whole text, and scrolling must find real blocks.
import { test, expect } from "./fixtures.ts";

const BLOCKS = 100_000;

async function openLarge(page: import("@playwright/test").Page, inputMode: string): Promise<void> {
  await page.goto(`/bench.html?input=${inputMode}&blocks=${BLOCKS}`);
  await page.waitForFunction(() => !!window.bench && window.bench.mount.paintedAt > 0, undefined, { timeout: 60_000 });
}

test.describe("a large document", () => {
  test.setTimeout(120_000);

  test("paints before every block is drawn, then select-all and copy return the whole text", async ({ page, context, inputMode, browserName }) => {
    test.skip(browserName !== "chromium", "Only Chromium lets tests read the system clipboard");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await openLarge(page, inputMode);
    const atPaint = await page.evaluate(() => ({ ...window.bench.mount, mode: window.bench.view.inputMode }));
    if (inputMode !== "auto") expect(atPaint.mode).toBe(inputMode);
    test.info().annotations.push({
      type: "first paint",
      description: `${Math.round(atPaint.paintedAt)} ms after navigation start, ${atPaint.blocksDrawnAtPaint} of ${BLOCKS} blocks drawn (mount view ${Math.round(atPaint.mountView)} ms)`,
    });
    expect(atPaint.blocksDrawnAtPaint).toBeGreaterThan(0);
    expect(atPaint.blocksDrawnAtPaint).toBeLessThan(BLOCKS / 20);

    await page.evaluate(() => window.bench.view.focus());
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+c");
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    const expected = await page.evaluate(() => window.bench.editor.doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")));
    expect(expected).toHaveLength(BLOCKS);
    const copiedLines = copied.split(/\n+/).filter((line) => line !== "");
    expect(copiedLines.length).toBe(BLOCKS);
    expect(copiedLines).toEqual(expected);
  });

  test("draws the blocks where it is scrolled to", async ({ page, inputMode }) => {
    await openLarge(page, inputMode);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight / 2));
    // Across the viewport there are drawn blocks and no placeholder.
    await page.waitForFunction(() => {
      const hits = [0.2, 0.35, 0.5, 0.65, 0.8].map((y) => document.elementFromPoint(window.innerWidth / 2, window.innerHeight * y));
      return hits.some((hit) => !!hit?.closest("#editor [data-block-id]")) && !hits.some((hit) => !!hit?.closest("[data-molat-deferred]"));
    }, undefined, { timeout: 10_000 });
  });
});
