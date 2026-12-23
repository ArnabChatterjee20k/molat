// The browser leaves blocks off screen out of its own copy when they were drawn after they were selected:
// what a copy, cut or drag carries must still be everything the selection covers (#1017).
import type { Page } from "@playwright/test";
import type { Selection } from "@molat/engine";
import { docText, openPlain, test, expect, type InputModeOption } from "./fixtures.ts";

// Many times what is drawn at first, and few enough that scrolling to all of it stays quick.
const LARGE = 3_000;

test.skip(({ browserName }) => browserName !== "chromium", "Only Chromium lets tests read the system clipboard");
test.beforeEach(({ context }) => context.grantPermissions(["clipboard-read", "clipboard-write"]));

/** Opens a document of paragraphs and selects from the first to the last as soon as it is painted, as whole blocks or as text. Returns how many parts were not drawn yet then. */
async function openSelected(page: Page, inputMode: InputModeOption["inputMode"], blocks: number, kind: "blocks" | "text"): Promise<number> {
  await page.goto(`/bench.html?input=${inputMode}&blocks=${blocks}`, { waitUntil: "commit" });
  // Selected in the page itself: by the time a second call got there, everything could be drawn.
  const found = await page.waitForFunction((kind) => {
    if (!window.bench || window.bench.mount.paintedAt === 0) return null;
    const { editor, view } = window.bench;
    // Counted first: selecting whole blocks can draw them.
    const undrawn = document.querySelectorAll("#editor [data-molat-deferred]").length;
    const ids = editor.doc.blocks.map((block) => block.id);
    const last = ids.at(-1)!;
    const selection: Selection = kind === "blocks" ? { kind, blockIds: ids } : { kind, anchor: { blockId: ids[0]!, offset: 0 }, head: { blockId: last, offset: window.bench.textLength(last) } };
    view.focus();
    const selected = editor.apply({ ops: [], actor: editor.actor, selectionAfter: selection, addToHistory: false });
    if (!selected.ok) throw new Error(selected.error.message);
    return { undrawn };
  }, kind);
  return (await found.jsonValue())!.undrawn;
}

/** Scrolls to each part that is not drawn yet, until none is left. */
async function drawAll(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const placeholder = document.querySelector("#editor [data-molat-deferred]");
      placeholder?.scrollIntoView();
      return !placeholder;
    },
    undefined,
    { polling: 20, timeout: 30_000 },
  );
}

/** What a collaborator does: a paragraph with a word, and a picture, far below what is on screen. */
function addBelow(page: Page): Promise<void> {
  return page.evaluate(() => {
    const { editor } = window.bench;
    const index = editor.doc.blocks.length - 5;
    const added = editor.apply({
      ops: [
        { type: "insert_block", parentId: null, index, block: { id: "added", type: "paragraph", content: [{ text: "added" }] } },
        { type: "insert_block", parentId: null, index: index + 1, block: { id: "picture", type: "image", attrs: { src: "/none.png", alt: "" } } },
      ],
      actor: { kind: "user", id: "someone-else" },
    });
    if (!added.ok) throw new Error(added.error.message);
  });
}

const documentLines = (page: Page): Promise<string[]> =>
  page.evaluate(() => window.bench.editor.doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("")).filter((text) => text !== ""));

async function clipboard(page: Page): Promise<{ lines: string[]; html: string }> {
  const { text, html } = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    return { text: await (await item!.getType("text/plain")).text(), html: await (await item!.getType("text/html")).text() };
  });
  return { lines: linesOf(text), html };
}

const linesOf = (text: string): string[] => text.split(/\n+/).filter((line) => line !== "");
const paragraphsIn = (html: string): number => html.match(/<p[ >]/g)?.length ?? 0;

for (const kind of ["blocks", "text"] as const) {
  test(`copy and cut of a ${kind} selection hold every block, those drawn after it was made too`, async ({ page, inputMode }) => {
    expect(await openSelected(page, inputMode, LARGE, kind)).toBeGreaterThan(0);
    await drawAll(page);
    const expected = await documentLines(page);
    expect(expected).toHaveLength(LARGE);

    await page.keyboard.press("ControlOrMeta+c");
    const copied = await clipboard(page);
    expect(copied.lines).toEqual(expected);
    expect(paragraphsIn(copied.html)).toBe(LARGE);

    await page.evaluate(() => navigator.clipboard.writeText(""));
    await page.keyboard.press("ControlOrMeta+x");
    const cut = await clipboard(page);
    expect(cut.lines).toEqual(expected);
    expect(paragraphsIn(cut.html)).toBe(LARGE);
    expect(await documentLines(page)).toEqual([]);
  });

  test(`in a document of a few screens, copy, drag, cut and paste of a ${kind} selection keep what was added off screen meanwhile`, async ({ page, inputMode }) => {
    await openSelected(page, inputMode, 150, kind);
    await addBelow(page);
    const expected = await documentLines(page);
    expect(expected).toHaveLength(151);

    await page.keyboard.press("ControlOrMeta+c");
    const copied = await clipboard(page);
    expect(copied.lines).toEqual(expected);
    expect(paragraphsIn(copied.html)).toBe(151);
    expect(copied.html).toContain("/none.png");

    // A real drag of the selected text, given up with Escape: only what it carries matters here.
    await page.evaluate(() => {
      document.addEventListener("dragstart", (event) => Object.assign(window, { dragged: [event.dataTransfer!.getData("text/plain"), event.dataTransfer!.getData("text/html")] }), { once: true });
    });
    const word = await page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector("#editor [data-block-id]")!);
      const box = range.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    });
    await page.mouse.move(word.x, word.y);
    await page.mouse.down();
    await page.mouse.move(word.x + 30, word.y + 40, { steps: 6 });
    const [text, html] = await page.evaluate(() => (window as unknown as { dragged: [string, string] }).dragged);
    expect(linesOf(text)).toEqual(expected);
    expect(paragraphsIn(html)).toBe(151);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    expect(await documentLines(page)).toEqual(expected);

    await page.keyboard.press("ControlOrMeta+x");
    expect((await clipboard(page)).lines).toEqual(expected);
    // Whole blocks are selected one by one, so what someone else added is copied with them but not removed.
    expect(await documentLines(page)).toEqual(kind === "blocks" ? ["added"] : []);
    if (kind === "blocks") return;
    await page.keyboard.press("ControlOrMeta+v");
    expect(await documentLines(page)).toEqual(expected);
  });
}

/** Selects a paragraph up to the start of the next one, the way people do. */
const wholeLine: Record<string, (page: Page, id: string) => Promise<void>> = {
  "a triple-click": (page, id) => page.locator(`[data-block-id="${id}"]`).click({ clickCount: 3 }),
  "Home, then Shift+Down": async (page, id) => {
    await page.locator(`[data-block-id="${id}"]`).click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+ArrowDown");
  },
};

for (const [how, selectLine] of Object.entries(wholeLine)) {
  test(`a copy after ${how} leaves the next paragraph out, and pastes into the middle of a line`, async ({ page, inputMode }) => {
    await openPlain(page, inputMode);
    // One line of its own to paste into, after the two that are there.
    await page.locator('[data-block-id="p2"]').click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("leftright");
    await selectLine(page, "p1");
    // The browser's selection reaches the next paragraph.
    expect(await page.evaluate(() => document.querySelector('[data-block-id="p2"]')!.contains(getSelection()!.focusNode))).toBe(true);
    await page.keyboard.press("ControlOrMeta+c");
    expect(paragraphsIn((await clipboard(page)).html)).toBe(1);
    await page.locator("#editor p").last().click();
    await page.keyboard.press("Home");
    for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ControlOrMeta+v");
    expect(linesOf(await docText(page))).toEqual(["one", "two", "leftoneright"]);
  });

  test(`a cut after ${how} and a paste put the paragraph back on its own line`, async ({ page, inputMode }) => {
    await openPlain(page, inputMode);
    await selectLine(page, "p1");
    await page.keyboard.press("ControlOrMeta+x");
    expect(linesOf(await docText(page))).toEqual(["two"]);
    await page.keyboard.press("ControlOrMeta+v");
    expect(linesOf(await docText(page))).toEqual(["one", "two"]);
  });

  test(`a drag after ${how} carries that paragraph alone`, async ({ page, inputMode }) => {
    await openPlain(page, inputMode);
    await selectLine(page, "p1");
    await page.evaluate(() => {
      document.addEventListener("dragstart", (event) => Object.assign(window, { dragged: event.dataTransfer!.getData("text/html") }), { once: true });
    });
    const box = (await page.locator('[data-block-id="p1"]').boundingBox())!;
    await page.mouse.move(box.x + 6, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + 60, box.y + 40, { steps: 6 });
    const html = await page.evaluate(() => (window as unknown as { dragged: string }).dragged);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    expect(paragraphsIn(html)).toBe(1);
  });
}

test("a copy from the end of a paragraph leaves that paragraph out", async ({ page, inputMode }) => {
  await openPlain(page, inputMode);
  await page.locator('[data-block-id="p1"]').click();
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("ControlOrMeta+c");
  expect(paragraphsIn((await clipboard(page)).html)).toBe(1);
  await page.locator('[data-block-id="p1"]').click();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ControlOrMeta+v");
  expect(linesOf(await docText(page))).toEqual(["otwone", "two"]);
});
