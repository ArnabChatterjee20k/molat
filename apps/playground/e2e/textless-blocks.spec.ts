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

/** Where a block is, once every image is drawn: until then, one takes the height of its alt text, also right after an undo brings it back. */
async function boxOf(page: Page, id: string): Promise<{ x: number; y: number; width: number; height: number }> {
  await page.evaluate(() => Promise.all([...document.querySelectorAll<HTMLImageElement>("#pane-a img")].map((image) => image.decode())));
  return (await block(page, id).boundingBox())!;
}

const commentButton = (page: Page) => page.locator('molat-toolbar[comment-popover="pane-a-comments"] ui-toolbar-button[data-action="comment"]');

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
        const line = await boxOf(page, id);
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

for (const [where, blocks] of [
  ["starts", [textless.divider, ...lines]],
  ["ends", [...lines, textless.image]],
] as const) {
  for (const how of ["the shortcut", "the button"]) {
    test(`Mod+A and then ${how} comments on all the text when the document ${where} without any`, async ({ page, inputMode }) => {
      await openWith(page, inputMode, blocks);
      const whole = await outline(page);
      await block(page, "a").click();
      await page.keyboard.press("ControlOrMeta+a");
      if (how === "the shortcut") await page.keyboard.press("ControlOrMeta+Alt+KeyM");
      else await commentButton(page).click();
      const compose = page.getByRole("textbox", { name: "Comment" });
      await expect(compose).toBeFocused();
      await page.keyboard.type("note");
      await expect(compose).toHaveValue("note");
      expect(await outline(page)).toEqual(whole);
      await page.keyboard.press("ControlOrMeta+Enter");
      await expect(compose).toBeHidden();
      await expect(page.locator("#pane-a .molat-view [data-comment-thread]")).toHaveText(["One", "Two words", "Three"]);
      await expect(page.locator("#pane-a-panel .molat-comment-item")).toContainText(["note"]);
      expect(await outline(page)).toEqual(whole);
    });
  }
}

test("Comment is off when what is selected has no text", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [textless.divider, paragraph("a", "")]);
  await block(page, "a").click();
  await page.keyboard.press("ControlOrMeta+a");
  await expect.poll(() => page.evaluate(() => window.molatDemo.a.selection.kind)).toBe("blocks");
  await expect(commentButton(page)).toHaveAttribute("disabled");
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await settle(page);
  await expect(page.getByRole("textbox", { name: "Comment" })).toBeHidden();

  await block(page, "a").click();
  await page.keyboard.type("One");
  await page.keyboard.press("ControlOrMeta+a");
  await expect(commentButton(page)).not.toHaveAttribute("disabled");
});

/** Every text in the document in order, and every block without text by its type. */
const flatOutline = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const read = (block: Block): string[] =>
      block.content ? [block.content.map((inline) => ("text" in inline ? inline.text : "")).join("")] : block.children ? block.children.flatMap(read) : [`<${block.type}>`];
    return window.molatDemo.a.doc.blocks.flatMap(read).join("|");
  });

/** Selects everything, does each thing in turn, types Q, and expects the text it gives. Undoes it before the next. */
async function expectTyped(page: Page, start: string, steps: readonly (readonly [name: string, act: () => Promise<void>, typed: string])[]): Promise<void> {
  const whole = await flatOutline(page);
  for (const [name, act, typed] of steps) {
    await block(page, start).click();
    await page.keyboard.press("ControlOrMeta+a");
    await settle(page);
    await act();
    await settle(page);
    await page.keyboard.type("Q");
    expect(await flatOutline(page), name).toBe(typed);
    await page.keyboard.press("ControlOrMeta+z");
    expect(await flatOutline(page), name).toBe(whole);
  }
}

const clickRightOf = async (page: Page, id: string): Promise<void> => {
  const line = await boxOf(page, id);
  await page.mouse.click(line.x + line.width - 4, line.y + line.height / 2);
};

for (const where of ["first", "last"]) {
  test(`clicks and arrows leave everything selected in a document that is one quote with an image ${where}`, async ({ page, inputMode }) => {
    const text = [paragraph("a", "One"), paragraph("b", "Two")];
    await openWith(page, inputMode, [{ id: "q", type: "blockquote", children: where === "first" ? [textless.image, ...text] : [...text, textless.image] }]);
    const typed = (words: string): string => (where === "first" ? `<image>|${words}` : `${words}|<image>`);
    await expectTyped(page, "a", [
      ["click", () => clickRightOf(page, "b"), typed("One|TwoQ")],
      ["left", () => page.keyboard.press("ArrowLeft"), typed("QOne|Two")],
      ["right", () => page.keyboard.press("ArrowRight"), typed("One|TwoQ")],
    ]);
  });

  test(`Mod+A with an image at one end and a closed toggle ${where}`, async ({ page, inputMode }) => {
    const toggle: Block = { id: "t", type: "toggle", children: [paragraph("name", "Title"), paragraph("hidden", "Hidden")] };
    await openWith(page, inputMode, where === "first" ? [toggle, paragraph("a", "One"), textless.image] : [textless.image, paragraph("a", "One"), toggle]);
    // Blocks put in by this editor show open.
    await block(page, "t").getByRole("button").first().click();
    await expect(block(page, "hidden")).toBeHidden();
    const whole = await flatOutline(page);
    const typed = (from: string, to: string): string => whole.replace(from, to);
    await expectTyped(page, "a", [
      ["click on the title", () => clickRightOf(page, "name"), typed("Title", "TitleQ")],
      ["click on a line", () => clickRightOf(page, "a"), typed("One", "OneQ")],
      ["left", () => page.keyboard.press("ArrowLeft"), where === "first" ? typed("Title", "QTitle") : typed("One", "QOne")],
      ["right", () => page.keyboard.press("ArrowRight"), where === "first" ? typed("One", "OneQ") : typed("Title", "TitleQ")],
    ]);
    await expect(block(page, "hidden")).toBeHidden();

    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+c");
    const html = await page.evaluate(async () => (await (await navigator.clipboard.read())[0]!.getType("text/html")).text());
    for (const part of ["<img", "One", "Title", "Hidden"]) expect(html).toContain(part);
    await page.keyboard.press("ControlOrMeta+x");
    await expect.poll(() => flatOutline(page)).toBe("");
    await page.keyboard.press("ControlOrMeta+v");
    // Under an image that comes last, the paste leaves a paragraph to type in.
    await expect.poll(() => flatOutline(page)).toBe(where === "first" ? `${whole}|` : whole);
  });
}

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
      const { width } = await boxOf(page, "2");
      // The picture is one pixel high: this waits until it stays in place, and checks that it is what gets the click.
      await block(page, "2").click({ position: { x: width - 4, y: 0.5 } });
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
    const words = await boxOf(page, "above");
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

test("keys act on each image of a row, also at the start and end of the document", async ({ page, inputMode }) => {
  for (const [around, kept] of [[[paragraph("above", "one"), paragraph("below", "two")], ["one", "two"]], [[paragraph("below", "two")], ["two"]], [[paragraph("above", "one")], ["one"]], [[paragraph("above", ""), paragraph("below", "")], ["", ""]]] as const) {
    const isBelow = around[0]!.id === "below";
    const document = [...(isBelow ? [] : [around[0]!]), image("1"), image("2"), image("3"), ...(isBelow ? around : around.slice(1))];
    await openWith(page, inputMode, document);
    const before = await outline(page);
    for (const id of ["1", "2", "3"]) {
      for (const [key, isReplaced] of [["Backspace", false], ["Delete", false], ["Enter", true], ["Q", true]] as const) {
        await block(page, id).click();
        await settle(page);
        await page.keyboard.press(key);
        await settle(page);
        const now = await outline(page);
        const name = `${key} on ${id} in ${before.join("|")}`;
        expect(now.filter((text) => text === "<image>"), name).toHaveLength(2);
        const text = now.filter((each) => each !== "<image>");
        if (isReplaced) expect(text.join("|"), name).not.toBe(kept.join("|"));
        for (const line of kept) expect(text, name).toContain(line);
        await page.keyboard.press("ControlOrMeta+z");
        expect(await outline(page), name).toEqual(before);
      }
    }
  }
});

test("Shift with an arrow or a click goes on from an image of a row to the text beside it, without the images between", async ({ page, inputMode }) => {
  const images = ["<image>", "<image>", "<image>"];
  await openWith(page, inputMode, [paragraph("top", "zero"), paragraph("above", "one"), image("1"), image("2"), image("3"), paragraph("below", "two")]);
  const before = await outline(page);
  const extendAndDelete = async (id: string, extend: () => Promise<void>): Promise<string[]> => {
    await block(page, id).click();
    await settle(page);
    await extend();
    await settle(page);
    await page.keyboard.press("Backspace");
    await settle(page);
    const now = await outline(page);
    await page.keyboard.press("ControlOrMeta+z");
    expect(await outline(page)).toEqual(before);
    return now;
  };
  for (const id of ["2", "3"]) {
    expect(await extendAndDelete(id, () => page.keyboard.press("Shift+ArrowRight")), id).toEqual(["zero", "one", ...images, "wo"]);
    expect(await extendAndDelete(id, () => page.keyboard.press("Shift+ArrowLeft")), id).toEqual(["zero", "on", ...images, "two"]);
    expect((await extendAndDelete(id, () => page.keyboard.press("Shift+ArrowDown"))).slice(0, 5), id).toEqual(["zero", "one", ...images]);
    const up = await extendAndDelete(id, () => page.keyboard.press("Shift+ArrowUp"));
    expect(up.filter((text) => text === "<image>"), id).toHaveLength(3);
    expect(up.at(-1), id).toBe("two");
    const line = await boxOf(page, "below");
    expect(await extendAndDelete(id, () => page.keyboard.down("Shift").then(() => page.mouse.click(line.x + line.width - 4, line.y + line.height / 2)).then(() => page.keyboard.up("Shift"))), id).toEqual(["zero", "one", ...images, ""]);
  }
  // With no text on that side, nothing more is selected.
  await openWith(page, inputMode, [paragraph("above", "one"), image("1"), image("2"), image("3")]);
  for (const key of ["Shift+ArrowRight", "Shift+ArrowDown", "Shift+End"]) {
    await block(page, "3").click();
    await page.keyboard.press(key);
    await settle(page);
    expect(await selected(page), key).toBe("3");
  }
});

for (const [name, comeBack] of [
  ["Tab", (page: Page) => page.locator("#before").click().then(() => page.keyboard.press("Tab"))],
  ["Shift+Tab", (page: Page) => page.locator("#after").click().then(() => page.keyboard.press("Shift+Tab"))],
  ["a call to focus()", (page: Page) => page.locator("#before").click().then(() => page.evaluate(() => document.querySelector<HTMLElement>("#pane-a .molat-view")!.focus()))],
] as const) {
  test(`an image is still selected after coming back from another field with ${name}`, async ({ page, inputMode }) => {
    await openWith(page, inputMode, [paragraph("heading", "Title"), paragraph("above", "one"), image("1"), image("2"), image("3"), paragraph("below", "two")]);
    await page.evaluate(() => {
      const view = document.querySelector("#pane-a .molat-view")!;
      for (const [id, where] of [["before", "beforebegin"], ["after", "afterend"]] as const) {
        const field = document.createElement("input");
        field.id = id;
        view.insertAdjacentElement(where, field);
      }
    });
    const before = await outline(page);
    for (const id of ["1", "2", "3"]) {
      await block(page, id).click();
      await settle(page);
      await comeBack(page);
      await settle(page);
      expect(await selected(page)).toBe(id);
      await page.keyboard.press("Q");
      await settle(page);
      const now = await outline(page);
      expect([now[0], now[1], now.at(-1)], id).toEqual(["Title", "one", "two"]);
      expect(now.filter((text) => text === "<image>"), id).toHaveLength(2);
      await page.keyboard.press("ControlOrMeta+z");
      expect(await outline(page)).toEqual(before);
    }
    // A click in the text on the way back goes where it was made.
    await block(page, "2").click();
    await page.locator("#before").click();
    const words = await boxOf(page, "below");
    await page.mouse.click(words.x + words.width - 4, words.y + words.height / 2);
    await settle(page);
    expect(await selected(page)).toBe("below:3");
  });
}

test("a field inside a selected block shows its caret", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [paragraph("above", "one"), image("1")]);
  await block(page, "1").click();
  const colors = await page.evaluate(() => {
    const view = document.querySelector("#pane-a .molat-view")!;
    const field = view.querySelector("[data-block-id='1']")!.appendChild(document.createElement("input"));
    const colors = [view, field].map((element) => getComputedStyle(element).caretColor);
    field.remove();
    return colors;
  });
  expect(colors[0]).toBe("rgba(0, 0, 0, 0)");
  expect(colors[1]).not.toBe("rgba(0, 0, 0, 0)");
});

test("a click at the end of the line above a selected image puts the caret there", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [paragraph("above", "one"), image("1"), image("2"), paragraph("below", "two")]);
  await block(page, "1").click();
  await settle(page);
  const line = await boxOf(page, "above");
  await page.mouse.click(line.x + line.width - 4, line.y + line.height / 2);
  await settle(page);
  expect(await selected(page)).toBe("above:3");
  await page.keyboard.type("!");
  expect(await outline(page)).toEqual(["one!", "<image>", "<image>", "two"]);
});

for (const [name, row] of Object.entries({ ...rows, "a divider": [{ ...textless.divider, id: "1" }] })) {
  test(`a double or triple click in the line above ${name} takes that line's text only`, async ({ page, inputMode }) => {
    await openWith(page, inputMode, [paragraph("above", "Some words"), ...row, paragraph("below", "End")]);
    const before = await outline(page);
    const others = before.slice(1);
    const line = (await block(page, "above").boundingBox())!;
    const y = line.y + line.height / 2;
    for (const [where, x, clicks, typed] of [["on a word", line.x + 10, 3, "Q"], ["after the text", line.x + line.width - 5, 3, "Q"], ["after the text", line.x + line.width - 5, 2, "Some wordsQ"]] as const) {
      const at = `${clicks} clicks ${where}`;
      await page.mouse.click(x, y, { clickCount: clicks });
      await page.keyboard.press("Q");
      await settle(page);
      expect(await outline(page), at).toEqual([typed, ...others]);
      await page.keyboard.press("ControlOrMeta+z");
      expect(await outline(page), at).toEqual(before);
    }
    await page.mouse.click(line.x + 10, y, { clickCount: 3 });
    await settle(page);
    await page.keyboard.press("Backspace");
    expect(await outline(page)).toEqual(["", ...others]);
  });
}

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

const divider = (id: string): Block => ({ ...textless.divider, id });
const toggle = (id: string, title: Block, ...hidden: Block[]): Block => ({ id, type: "toggle", children: [title, ...hidden] });

/** The view opens a toggle for whoever puts it in the document. */
async function closeToggle(page: Page): Promise<void> {
  await block(page, "t").locator("button").first().click();
  await expect(block(page, "in")).toBeHidden();
}

/** Presses a key until the selection has been in `last`, or often enough to see that it never gets there. Returns the blocks it was in. */
async function walk(page: Page, key: string, last: string): Promise<string[]> {
  const blocks = [(await selected(page)).split(":")[0]!];
  for (let presses = 0; presses < 20 && blocks.at(-1) !== last; presses++) {
    await page.keyboard.press(key);
    await settle(page);
    const at = (await selected(page)).split(":")[0]!;
    if (at !== blocks.at(-1)) blocks.push(at);
  }
  return blocks;
}

for (const [name, title, stops] of [
  ["a title", paragraph("name", "Title"), ["a", "1", "name", "b"]],
  ["a divider as its title", divider("name"), ["a", "1", "b"]],
] as const) {
  test(`arrows go past images, dividers and a closed toggle with ${name}, without opening it`, async ({ page, inputMode }) => {
    await openWith(page, inputMode, [paragraph("a", "one"), divider("d"), image("1"), toggle("t", title, paragraph("in", "hidden"), image("in2")), paragraph("b", "two")]);
    await block(page, "a").click();
    await closeToggle(page);
    for (const [forward, back] of [["ArrowRight", "ArrowLeft"], ["ArrowDown", "ArrowUp"]] as const) {
      expect(await walk(page, forward, "b"), forward).toEqual(stops);
      expect(await walk(page, back, "a"), back).toEqual([...stops].reverse());
      await expect(block(page, "in")).toBeHidden();
    }
  });
}

test("Mod+A takes an image that ends what a closed toggle hides at the end", async ({ page, inputMode }) => {
  for (const last of [image("x"), divider("x"), contents("x")]) {
    await openWith(page, inputMode, [paragraph("a", "one"), toggle("t", paragraph("name", "Title"), paragraph("in", "hidden"), last)]);
    await block(page, "a").click();
    await closeToggle(page);
    await page.keyboard.press("ControlOrMeta+a");
    await settle(page);
    await page.keyboard.press("Backspace");
    expect(await outline(page), last.type).toEqual([""]);
  }
});

test("Mod+A right after a click in an empty line between two images selects everything", async ({ page, inputMode }) => {
  await openWith(page, inputMode, [textless.image, paragraph("a", ""), { ...textless.image, id: "y" }]);
  const selected = () => page.evaluate(() => window.molatDemo.a.selection);
  const line = await boxOf(page, "a");
  // More than once: whether the key comes before the browser is done with the click is a matter of milliseconds.
  for (let time = 0; time < 5; time++) {
    await page.mouse.click(line.x + 5, line.y + line.height / 2);
    await page.keyboard.press("ControlOrMeta+a");
    await settle(page);
    expect(await selected()).toEqual({ kind: "blocks", blockIds: ["x", "a", "y"] });
    // A click alone still puts the caret back in the line.
    await page.mouse.click(line.x + 5, line.y + line.height / 2);
    await expect.poll(selected).toEqual({ kind: "text", anchor: { blockId: "a", offset: 0 }, head: { blockId: "a", offset: 0 } });
  }
});
