// Blocks without text (an image, a divider, a table of contents) next to the caret or at either end of the document:
// the browser can't keep a caret or a selection there by itself.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

const pixel = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const textless = {
  image: { id: "x", type: "image", attrs: { src: pixel, alt: "A picture" } },
  divider: { id: "x", type: "horizontal_rule" },
  "table of contents": { id: "x", type: "table_of_contents" },
} satisfies Record<string, Block>;
const kinds = Object.keys(textless) as (keyof typeof textless)[];

test.skip(({ browserName }) => browserName !== "chromium", "Only Chromium lets tests read the system clipboard");
test.beforeEach(({ context }) => context.grantPermissions(["clipboard-read", "clipboard-write"]));

/** Opens the demo on these blocks alone. */
async function openWith(page: Page, inputMode: string, blocks: readonly Block[]): Promise<void> {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate((json) => {
    const blocks = JSON.parse(json) as Block[];
    const editor = window.molatDemo.a;
    const old = editor.doc.blocks.map((block) => block.id);
    const ops = [
      ...blocks.map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })),
      ...old.map((blockId) => ({ type: "remove_block" as const, blockId })),
    ];
    const replaced = editor.apply({ ops, actor: editor.actor, addToHistory: false });
    if (!replaced.ok) throw new Error(replaced.error.message);
  }, JSON.stringify(blocks));
}

/** Each block of the document: its text, or its type in angle brackets. */
const outline = (page: Page): Promise<string[]> =>
  page.evaluate(() => window.molatDemo.a.doc.blocks.map((block) => (block.content ? block.content.map((inline) => ("text" in inline ? inline.text : "")).join("") : `<${block.type}>`)));

const block = (page: Page, id: string) => page.locator(`#pane-a [data-block-id="${id}"]`);

/** Whether the browser's caret is in the block the document's caret is in, not beside it. */
const isCaretInItsBlock = (page: Page): Promise<boolean> =>
  page.evaluate(() => {
    const { selection } = window.molatDemo.a;
    const caret = getSelection()!;
    if (selection.kind !== "text" || !caret.isCollapsed) return false;
    return !!document.querySelector(`#pane-a [data-block-id="${selection.head.blockId}"]`)?.contains(caret.focusNode);
  });

/** Lets the browser move its caret, which it does a frame or more after the paste. */
const settle = (page: Page): Promise<void> => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)))));

for (const kind of kinds) {
  const mark = `<${textless[kind].type}>`;

  test.describe(`after a pasted ${kind}`, () => {
    async function pasteAtEnd(page: Page, inputMode: string): Promise<void> {
      await openWith(page, inputMode, [paragraph("above", "First"), textless[kind], paragraph("below", "")]);
      await block(page, "x").click();
      await page.keyboard.press("ControlOrMeta+c");
      await block(page, "below").click();
      await page.keyboard.press("ControlOrMeta+v");
      await expect.poll(() => outline(page)).toEqual(["First", mark, mark, ""]);
      await settle(page);
    }

    test("typing goes in the paragraph below it", async ({ page, inputMode }) => {
      await pasteAtEnd(page, inputMode);
      expect(await isCaretInItsBlock(page)).toBe(true);
      await page.keyboard.type("Zed");
      expect(await outline(page)).toEqual(["First", mark, mark, "Zed"]);
      await page.keyboard.press("ControlOrMeta+z");
      await page.keyboard.press("ControlOrMeta+z");
      expect(await outline(page)).toEqual(["First", mark, ""]);
    });

    test("Enter adds a paragraph below it", async ({ page, inputMode }) => {
      await pasteAtEnd(page, inputMode);
      await page.keyboard.press("Enter");
      await page.keyboard.type("Zed");
      expect(await outline(page)).toEqual(["First", mark, mark, "", "Zed"]);
    });

    test("undo takes it out, and typing goes where it was pasted", async ({ page, inputMode }) => {
      await pasteAtEnd(page, inputMode);
      await page.keyboard.press("ControlOrMeta+z");
      await expect.poll(() => outline(page)).toEqual(["First", mark, ""]);
      await settle(page);
      await page.keyboard.type("Zed");
      expect(await outline(page)).toEqual(["First", mark, "Zed"]);
    });

    test("typing goes between it and the rest of the text it was pasted into", async ({ page, inputMode }) => {
      await openWith(page, inputMode, [paragraph("above", "First"), textless[kind], paragraph("below", "ab")]);
      await block(page, "x").click();
      await page.keyboard.press("ControlOrMeta+c");
      await block(page, "below").click();
      await page.keyboard.press("Home");
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ControlOrMeta+v");
      await expect.poll(() => outline(page)).toEqual(["First", mark, "a", mark, "b"]);
      await settle(page);
      await page.keyboard.type("Z");
      expect(await outline(page)).toEqual(["First", mark, "a", mark, "Zb"]);
    });
  });

  for (const [where, blocks] of [
    ["ends", [paragraph("a", "One"), textless[kind]]],
    ["starts", [textless[kind], paragraph("a", "One")]],
  ] as const) {
    const whole = blocks.map((part) => ("content" in part ? "One" : mark));

    test.describe(`Mod+A when the document ${where} with a ${kind}`, () => {
      test.beforeEach(async ({ page, inputMode }) => {
        await openWith(page, inputMode, blocks);
        await block(page, "a").click();
        await page.keyboard.press("End");
        await page.keyboard.press("ControlOrMeta+a");
        await settle(page);
      });

      test("selects everything, and typing replaces it", async ({ page }) => {
        expect(await page.evaluate(() => window.molatDemo.a.selection)).toEqual({ kind: "blocks", blockIds: blocks.map((part) => part.id) });
        await page.keyboard.type("New");
        expect(await outline(page)).toEqual(["New"]);
        // The letter that replaced the selection is a step of its own, as over selected text.
        await page.keyboard.press("ControlOrMeta+z");
        await page.keyboard.press("ControlOrMeta+z");
        expect(await outline(page)).toEqual(whole);
      });

      test("copies and pastes everything", async ({ page }) => {
        await page.keyboard.press("ControlOrMeta+c");
        await page.keyboard.press("ControlOrMeta+v");
        await expect.poll(() => page.evaluate(() => window.molatDemo.a.doc.blocks.some((part) => part.id === "a"))).toBe(false);
        // Below something without text there is a paragraph to type in.
        expect(await outline(page)).toEqual(where === "ends" ? [...whole, ""] : whole);
        await settle(page);
        await page.keyboard.type("Z");
        expect(await outline(page)).toEqual(where === "ends" ? [...whole, "Z"] : [mark, "OneZ"]);
      });

      test("cuts everything, and a paste brings it back", async ({ page }) => {
        await page.keyboard.press("ControlOrMeta+x");
        await expect.poll(() => outline(page)).toEqual([""]);
        await page.keyboard.press("ControlOrMeta+v");
        await expect.poll(() => outline(page)).toEqual(where === "ends" ? [...whole, ""] : whole);
      });
    });
  }
}

const lines = [paragraph("a", "One"), paragraph("b", "Two words"), paragraph("c", "Three")];

// Chromium takes a table of contents as it does an image.
for (const kind of ["image", "divider"] as const) {
  const start: Block = textless[kind];
  const end: Block = { ...start, id: "y" };
  const mark = `<${start.type}>`;
  for (const [where, blocks] of [
    ["first", [start, ...lines]],
    ["last", [...lines, end]],
    ["at both ends", [start, ...lines, end]],
    ["the only thing", [start]],
  ] as const) {
    const hasText = where !== "the only thing";
    // Under something without text that is alone, the editor keeps an empty paragraph.
    const whole = hasText ? blocks.map((part) => part.content?.map((inline) => ("text" in inline ? inline.text : "")).join("") ?? mark) : [mark, ""];
    const typedIn = (text: string, typed: string): string[] => whole.map((each) => (each === text ? typed : each));
    const atStart = hasText ? typedIn("One", "QOne") : [mark, "Q"];
    const atEnd = hasText ? typedIn("Three", "ThreeQ") : [mark, "Q"];

    async function selectAll(page: Page): Promise<void> {
      await page.keyboard.press("ControlOrMeta+a");
      await expect.poll(() => page.evaluate(() => { const { selection, doc } = window.molatDemo.a; return selection.kind === "blocks" && selection.blockIds.length === doc.blocks.length; })).toBe(true);
      await settle(page);
    }

    test(`a click after Mod+A decides where typing goes, with a ${kind} ${where}`, async ({ page, inputMode }) => {
      await openWith(page, inputMode, blocks);
      await block(page, hasText ? "b" : "x").click();
      const surface = page.locator("#pane-a .molat-view");
      /** Clicks at the height of a block: on what is in it, or right of it. */
      const clickLine = async (id: string, side: "on" | "right of"): Promise<void> => {
        const line = (await block(page, id).boundingBox())!;
        const around = (await surface.boundingBox())!;
        await page.mouse.click(side === "on" ? line.x + 1 : around.x + around.width - 30, line.y + line.height / 2);
      };
      const clicks: [name: string, click: () => Promise<void>, typed: string[]][] = [
        ["below everything", async () => {
          const around = (await surface.boundingBox())!;
          await page.mouse.click(around.x + 60, around.y + around.height - 6);
        }, atEnd],
      ];
      if (hasText) {
        clicks.push(["on a word", () => clickLine("b", "on"), typedIn("Two words", "QTwo words")]);
        clicks.push(["right of a line", () => clickLine("b", "right of"), typedIn("Two words", "Two wordsQ")]);
        clicks.push(["right of the last line", () => clickLine("c", "right of"), atEnd]);
      }
      // On it or beside it, the click selects it alone, and typing goes in its place.
      const id = where === "last" ? "y" : "x";
      const replaced = where === "last" ? [...whole.slice(0, -1), "Q"] : ["Q", ...whole.slice(1)];
      clicks.push([`on the ${kind}`, () => clickLine(id, "on"), replaced], [`beside the ${kind}`, () => clickLine(id, "right of"), replaced]);
      for (const [name, click, typed] of clicks) {
        await selectAll(page);
        await click();
        await settle(page);
        await page.keyboard.type("Q");
        expect(await outline(page), name).toEqual(typed);
        await page.keyboard.press("ControlOrMeta+z");
        expect(await outline(page), name).toEqual(whole);
      }
    });

    test(`arrows, Home, End and page keys leave everything selected with Mod+A, with a ${kind} ${where}`, async ({ page, inputMode }) => {
      await openWith(page, inputMode, blocks);
      await block(page, hasText ? "b" : "x").click();
      await selectAll(page);
      for (const [key, typed] of [["ArrowLeft", atStart], ["ArrowRight", atEnd], ["ArrowDown", atEnd], ["End", atEnd], ["PageUp", atStart], ["PageDown", atEnd], ["ArrowUp", null], ["Home", null]] as const) {
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.press(key);
        await page.keyboard.type("Q");
        const after = await outline(page);
        // Up and Home go by lines from where the selection ends, as in any text.
        if (typed) expect(after, key).toEqual(typed);
        expect(after.join("|").replace("Q", ""), key).toBe(whole.join("|"));
        expect(after.join("|"), key).toContain("Q");
        await page.keyboard.press("ControlOrMeta+z");
        expect(await outline(page), key).toEqual(whole);
      }
    });
  }
}

test("Mod+A between two images copies both, and text selected by hand between them leaves them alone", async ({ page, inputMode }) => {
  const [first, last] = [textless.image, { ...textless.image, id: "y" }];
  await openWith(page, inputMode, [first, ...lines, last]);
  await block(page, "b").click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("ControlOrMeta+c");
  const html = await page.evaluate(async () => (await (await navigator.clipboard.read())[0]!.getType("text/html")).text());
  expect(html.match(/<img/g)).toHaveLength(2);

  // The same text the browser shows as selected for the whole document.
  await block(page, "a").click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  await page.keyboard.press("Backspace");
  expect(await outline(page)).toEqual(["<image>", "", "<image>"]);
});

test("Mod+A in a large document that ends with an image off screen selects the image too", async ({ page, inputMode }) => {
  await page.goto(`/bench.html?input=${inputMode}&blocks=3000`);
  await page.waitForFunction(() => !!window.bench && window.bench.mount.paintedAt > 0);
  await page.evaluate((image) => {
    const { editor } = window.bench;
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: editor.doc.blocks.length, block: image }], actor: editor.actor });
  }, textless.image);
  await page.locator("#editor [data-block-id]").first().click();
  await page.keyboard.press("ControlOrMeta+a");
  await settle(page);
  expect(await page.evaluate(() => { const { selection } = window.bench.editor; return selection.kind === "blocks" ? selection.blockIds.length : 0; })).toBe(3001);
  await page.keyboard.press("Backspace");
  expect(await page.evaluate(() => window.bench.editor.doc.blocks.map((part) => part.content?.length))).toEqual([0]);
});

/** What is selected: the ids of whole blocks, or the block and offset of a caret. */
const selected = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const { selection } = window.molatDemo.a;
    return selection.kind === "blocks" ? selection.blockIds.join() : `${selection.head.blockId}:${selection.head.offset}`;
  });

const image = (id: string): Block => ({ ...textless.image, id });
const contents = (id: string): Block => ({ ...textless["table of contents"], id });
const rows: Record<string, readonly Block[]> = {
  "three images": [image("1"), image("2"), image("3")],
  "an image between two tables of contents": [contents("1"), image("2"), contents("3")],
  "a table of contents between images": [image("1"), contents("2"), image("3")],
};

for (const [name, row] of Object.entries(rows)) {
  const title: Block = { id: "heading", type: "heading", content: [{ text: "Title" }] };
  const blocks = [title, paragraph("above", "Some words"), ...row, paragraph("below", "End")];
  const types = row.map(({ type }) => `<${type}>`);

  test(`the middle one of ${name} can be selected, and keys act on it`, async ({ page, inputMode }) => {
    await openWith(page, inputMode, blocks);
    const select = async () => {
      const box = (await block(page, "2").boundingBox())!;
      await page.mouse.click(box.x + box.width - 4, box.y + box.height / 2);
      await settle(page);
      expect(await selected(page)).toBe("2");
      expect(await page.evaluate(() => getComputedStyle(document.querySelector("#pane-a .molat-view")!).caretColor)).toBe("rgba(0, 0, 0, 0)");
    };
    await block(page, "below").click();
    const before = ["Title", "Some words", ...types, "End"];
    const without = ["Title", "Some words", types[0], types[2], "End"];
    for (const [key, after] of [["Backspace", without], ["Delete", without], ["ControlOrMeta+Backspace", without], ["ControlOrMeta+Delete", without], ["ControlOrMeta+x", without], ["ControlOrMeta+c", before], ["Shift", before]] as const) {
      await select();
      await page.keyboard.press(key);
      await settle(page);
      const now = await outline(page);
      expect(now.filter((text) => text !== ""), key).toEqual(after);
      if (after === before) expect(await selected(page), key).toBe("2");
      else {
        await page.keyboard.press("ControlOrMeta+z");
        expect(await outline(page), key).toEqual(before);
      }
    }
    for (const key of ["Q", "Enter"]) {
      await select();
      await page.keyboard.press(key);
      const now = await outline(page);
      expect([now[0], now[1], now.at(-1)], key).toEqual(["Title", "Some words", "End"]);
      expect(now, key).not.toEqual(before);
      await page.keyboard.press("ControlOrMeta+z");
      expect(await outline(page), key).toEqual(before);
    }
    // A click in the text the browser's caret is held in is only a click.
    await select();
    const words = (await block(page, "above").boundingBox())!;
    await page.mouse.click(words.x + words.width - 4, words.y + words.height / 2);
    await settle(page);
    expect(await selected(page)).toBe("above:10");
    await page.keyboard.type("!");
    expect(await outline(page)).toEqual(["Title", "Some words!", ...types, "End"]);
  });

  test(`arrows go over ${name} one by one`, async ({ page, inputMode }) => {
    await openWith(page, inputMode, blocks);
    for (const [forward, back] of [["ArrowRight", "ArrowLeft"], ["ArrowDown", "ArrowUp"]] as const) {
      await block(page, "above").click();
      await page.keyboard.press("End");
      for (const [key, stops] of [[forward, ["1", "2", "3", "below:0"]], [back, ["3", "2", "1", "above:10"]]] as const) {
        for (const stop of stops) {
          await page.keyboard.press(key);
          await settle(page);
          expect(await selected(page), key).toBe(stop);
        }
      }
    }
  });
}

test("arrows go from one end to the other past images and dividers, and stay at an end without text", async ({ page, inputMode }) => {
  const divider = (id: string): Block => ({ ...textless.divider, id });
  await openWith(page, inputMode, [divider("d1"), image("1"), paragraph("a", "one"), divider("d2"), image("2"), divider("d3"), image("3"), paragraph("b", "two"), image("4"), divider("d4")]);
  for (const [forward, back] of [["ArrowRight", "ArrowLeft"], ["ArrowDown", "ArrowUp"]] as const) {
    await block(page, "a").click();
    await page.keyboard.press("End");
    for (const [key, stops] of [[forward, ["2", "3", "b:0"]], ["End", ["b:3"]], [forward, ["4", "4"]], [back, ["b:3"]], ["Home", ["b:0"]], [back, ["3", "2", "a:3"]], ["Home", ["a:0"]], [back, ["1", "1"]], [forward, ["a:0"]]] as const) {
      for (const stop of stops) {
        await page.keyboard.press(key);
        await settle(page);
        expect(await selected(page), key).toBe(stop);
      }
    }
  }
});

test("an image stays selected while someone else writes in the text beside the row", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [paragraph("above", "one"), image("1"), image("2"), image("3")]);
  await block(page, "2").click();
  const result = await page.evaluate(() => window.molatDemo.a.applyRemote({ ops: [{ type: "insert_inline", blockId: "above", offset: 0, inlines: [{ text: "By Ben: " }] }], actor: { kind: "user", id: "ben" } } as never));
  expect(result).toMatchObject({ ok: true });
  await settle(page);
  expect(await selected(page)).toBe("2");
  await page.keyboard.press("Delete");
  expect(await outline(page)).toEqual(["By Ben: one", "<image>", "<image>"]);
});
