// A large document draws only the blocks near the viewport before its first paint (#515), and the rest
// later: select-all and copy must still return the whole text, and scrolling must find real blocks.
import { test, expect } from "./fixtures.ts";

const BLOCKS = 100_000;
// Select-all and copy of 100,000 blocks took about 45 s on CI, too close to the test's time limit; 20,000 is still
// far past the size whose first render is deferred. The test logs how the time splits between the two.
const COPIED_BLOCKS = 20_000;

async function openLarge(page: import("@playwright/test").Page, inputMode: string, blocks = BLOCKS): Promise<void> {
  await page.goto(`/bench.html?input=${inputMode}&blocks=${blocks}`);
  await page.waitForFunction(() => !!window.bench && window.bench.mount.paintedAt > 0, undefined, { timeout: 60_000 });
}

/** Presses Mod+A and times it from keydown: to the end of the key's handlers, and to the frame after the next one. */
async function timeSelectAll(page: import("@playwright/test").Page): Promise<{ handlerMs: number; paintedMs: number; setSelectionMs: number }> {
  await page.evaluate(() => {
    const times = ((window as unknown as { keyTimes: { start: number; handled: number; setSelection: number } }).keyTimes = { start: 0, handled: 0, setSelection: 0 });
    // How much of the handler is the browser placing the DOM selection (and the style and layout that forces).
    const native = Selection.prototype.setBaseAndExtent;
    Selection.prototype.setBaseAndExtent = function (this: Selection, ...args: Parameters<Selection["setBaseAndExtent"]>) {
      const startedAt = performance.now();
      native.apply(this, args);
      times.setSelection += performance.now() - startedAt;
    };
    // Only the letter's keydown: the modifier is pressed first and fires its own.
    document.addEventListener("keydown", (event) => {
      if (event.key === "a") times.start = performance.now();
    }, { capture: true });
    document.addEventListener("keydown", (event) => {
      if (event.key === "a") times.handled = performance.now();
    });
  });
  await page.keyboard.press("ControlOrMeta+a");
  return page.evaluate(
    () =>
      new Promise<{ handlerMs: number; paintedMs: number; setSelectionMs: number }>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const times = (window as unknown as { keyTimes: { start: number; handled: number; setSelection: number } }).keyTimes;
            resolve({ handlerMs: Math.round(times.handled - times.start), paintedMs: Math.round(performance.now() - times.start), setSelectionMs: Math.round(times.setSelection) });
          }),
        ),
      ),
  );
}

test.describe("a large document", () => {
  test.setTimeout(120_000);

  test("paints before every block is drawn", async ({ page, inputMode }) => {
    await openLarge(page, inputMode);
    const atPaint = await page.evaluate(() => ({ ...window.bench.mount, mode: window.bench.view.inputMode }));
    if (inputMode !== "auto") expect(atPaint.mode).toBe(inputMode);
    test.info().annotations.push({
      type: "first paint",
      description: `${Math.round(atPaint.paintedAt)} ms after navigation start, ${atPaint.blocksDrawnAtPaint} of ${BLOCKS} blocks drawn (mount view ${Math.round(atPaint.mountView)} ms)`,
    });
    expect(atPaint.blocksDrawnAtPaint).toBeGreaterThan(0);
    expect(atPaint.blocksDrawnAtPaint).toBeLessThan(BLOCKS / 20);
  });

  test("select-all and copy return the whole text, though most blocks were not drawn", async ({ page, context, inputMode, browserName }) => {
    test.skip(browserName !== "chromium", "Only Chromium lets tests read the system clipboard");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await openLarge(page, inputMode, COPIED_BLOCKS);
    // Most blocks were not drawn at first paint (idle drawing may have caught up since: copy must be right either way).
    expect(await page.evaluate(() => window.bench.mount.blocksDrawnAtPaint)).toBeLessThan(COPIED_BLOCKS / 20);
    const placeholdersAtSelectAll = await page.evaluate(() => {
      window.bench.view.focus();
      return document.querySelectorAll("#editor [data-molat-deferred]").length;
    });
    const selectAll = await timeSelectAll(page);
    const startedAt = Date.now();
    await page.keyboard.press("ControlOrMeta+c");
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    const copyMs = Date.now() - startedAt;
    // For comparison, the browser's own select-all on the same blocks, all drawn now.
    await page.keyboard.press("ArrowLeft");
    const nativeSelectAll = await timeSelectAll(page);
    console.log(
      `${COPIED_BLOCKS} blocks (${inputMode}), ${placeholdersAtSelectAll} placeholders left: select-all ${selectAll.handlerMs} ms in the key handler (${selectAll.setSelectionMs} ms of it setting the DOM selection), ` +
        `${selectAll.paintedMs} ms to the frame after; copy and clipboard read ${copyMs} ms; ` +
        `the browser's select-all once all drawn ${nativeSelectAll.handlerMs} ms in the key handler, ${nativeSelectAll.paintedMs} ms to the frame after`,
    );
    const expected = await page.evaluate(() => window.bench.editor.doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")));
    expect(expected).toHaveLength(COPIED_BLOCKS);
    const copiedLines = copied.split(/\n+/).filter((line) => line !== "");
    expect(copiedLines.length).toBe(COPIED_BLOCKS);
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
