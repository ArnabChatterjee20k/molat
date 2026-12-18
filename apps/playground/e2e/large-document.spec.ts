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

interface SelectAllTimes {
  /** From the letter's keydown to the end of its handlers. */
  handlerMs: number;
  /** From the letter's keydown to the frame after the next one. */
  paintedMs: number;
  /** From the letter's keydown to the end of the editor's change listeners (the command, the view's render and selection). */
  changedMs: number;
  /** Spent in setBaseAndExtent (with the style and layout it forces), insertBefore and remove. */
  setSelectionMs: number;
  insertMs: number;
  removeMs: number;
  /** Spent in the editor's run (command and listeners), the view's render, its block tree's update, and its DOM selection sync. */
  runMs: number;
  renderMs: number;
  treeUpdateMs: number;
  syncSelectionMs: number;
}

/** Presses Mod+A and times its parts, to show where the time of a select-all goes. */
async function timeSelectAll(page: import("@playwright/test").Page): Promise<SelectAllTimes> {
  await page.evaluate(() => {
    const times = { start: 0, handled: 0, changed: 0, setSelection: 0, insert: 0, remove: 0, run: 0, render: 0, treeUpdate: 0, syncSelection: 0 };
    (window as unknown as { keyTimes: typeof times }).keyTimes = times;
    const timed = (proto: object, name: string, key: "setSelection" | "insert" | "remove" | "run" | "render" | "treeUpdate" | "syncSelection") => {
      const target = proto as Record<string, (...args: unknown[]) => unknown>;
      const native = target[name]!;
      target[name] = function (this: unknown, ...args: unknown[]) {
        const startedAt = performance.now();
        try {
          return native.apply(this, args);
        } finally {
          times[key] += performance.now() - startedAt;
        }
      };
      return () => (target[name] = native);
    };
    const view = window.bench.view as unknown as { tree: object };
    const restore = [
      timed(Selection.prototype, "setBaseAndExtent", "setSelection"),
      timed(Node.prototype, "insertBefore", "insert"),
      timed(Element.prototype, "remove", "remove"),
      timed(window.bench.editor, "run", "run"),
      timed(view, "render", "render"),
      timed(view.tree, "update", "treeUpdate"),
      timed(view, "syncDOMSelection", "syncSelection"),
    ];
    // Only the letter's keydown: the modifier is pressed first and fires its own.
    const onStart = (event: KeyboardEvent) => {
      if (event.key === "a") times.start = performance.now();
    };
    const onHandled = (event: KeyboardEvent) => {
      if (event.key !== "a") return;
      times.handled = performance.now();
      for (const undo of restore) undo();
      document.removeEventListener("keydown", onStart, { capture: true });
      document.removeEventListener("keydown", onHandled);
      stopListening();
    };
    const stopListening = window.bench.editor.subscribe(() => {
      if (times.start > 0 && times.changed === 0) times.changed = performance.now();
    });
    document.addEventListener("keydown", onStart, { capture: true });
    document.addEventListener("keydown", onHandled);
  });
  await page.keyboard.press("ControlOrMeta+a");
  return page.evaluate(
    () =>
      new Promise<SelectAllTimes>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const t = (window as unknown as { keyTimes: Record<"start" | "handled" | "changed" | "setSelection" | "insert" | "remove" | "run" | "render" | "treeUpdate" | "syncSelection", number> }).keyTimes;
            const ms = (n: number) => Math.round(n);
            resolve({
              handlerMs: ms(t.handled - t.start),
              paintedMs: ms(performance.now() - t.start),
              changedMs: t.changed ? ms(t.changed - t.start) : -1,
              setSelectionMs: ms(t.setSelection),
              insertMs: ms(t.insert),
              removeMs: ms(t.remove),
              runMs: ms(t.run),
              renderMs: ms(t.render),
              treeUpdateMs: ms(t.treeUpdate),
              syncSelectionMs: ms(t.syncSelection),
            });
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
    console.log(`${COPIED_BLOCKS} blocks (${inputMode}), ${placeholdersAtSelectAll} placeholders left: select-all ${JSON.stringify(selectAll)}; copy and clipboard read ${copyMs} ms; the browser's select-all once all drawn ${JSON.stringify(nativeSelectAll)}`);
    const expected = await page.evaluate(() => window.bench.editor.doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")));
    expect(expected).toHaveLength(COPIED_BLOCKS);
    const copiedLines = copied.split(/\n+/).filter((line) => line !== "");
    expect(copiedLines.length).toBe(COPIED_BLOCKS);
    expect(copiedLines).toEqual(expected);
  });

  // Diagnostic (temporary): where the time of drawing every block at once goes, and how long idle drawing takes.
  for (const withSelection of [true, false]) {
    test(`diagnose drawing all at once (${withSelection ? "with" : "without"} a caret)`, async ({ page, inputMode }) => {
      await openLarge(page, inputMode, COPIED_BLOCKS);
      const result = await page.evaluate((hasCaret) => {
        const view = window.bench.view as unknown as { tree: { materializeNext(blocks: unknown, count: number): boolean }; render(): void };
        if (hasCaret) window.bench.view.focus();
        else document.getSelection()?.removeAllRanges();
        const placeholders = document.querySelectorAll("#editor [data-molat-deferred]").length;
        let t = performance.now();
        view.tree.materializeNext(window.bench.editor.doc.blocks, 1e9);
        view.render();
        const drawMs = performance.now() - t;
        t = performance.now();
        void document.documentElement.offsetHeight;
        const layoutMs = performance.now() - t;
        t = performance.now();
        void document.getSelection()?.isCollapsed;
        const selectionReadMs = performance.now() - t;
        return { placeholders, drawMs: Math.round(drawMs), layoutMs: Math.round(layoutMs), selectionReadMs: Math.round(selectionReadMs) };
      }, withSelection);
      console.log(`diagnose ${COPIED_BLOCKS} (${inputMode}, ${withSelection ? "caret" : "no selection"}): ${JSON.stringify(result)}`);
    });
  }

  test("diagnose how long idle drawing takes", async ({ page, inputMode }) => {
    await openLarge(page, inputMode);
    const startedAt = await page.evaluate(() => performance.now());
    await page.waitForFunction(() => document.querySelectorAll("#editor [data-molat-deferred]").length === 0, undefined, { timeout: 90_000, polling: 250 });
    const doneAt = await page.evaluate(() => performance.now());
    console.log(`diagnose idle drawing of ${BLOCKS} (${inputMode}): done ${Math.round(doneAt - startedAt)} ms after first paint`);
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
