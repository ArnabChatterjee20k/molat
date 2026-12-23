import { commands, docText, domBlocks, domSelection, expect, inputMode, modelSelection, openPlain, select, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode: mode }) => {
  await openPlain(page, mode);
});

test("uses the expected input path", async ({ page, inputMode: mode, browserName }) => {
  const expected = mode === "auto" ? (browserName === "chromium" ? "editcontext" : "contenteditable") : mode;
  expect(await inputMode(page)).toBe(expected);
});

test("types where the user clicked", async ({ page }) => {
  await page.locator('[data-block-id="p2"]').click({ position: { x: 1, y: 5 } });
  await page.keyboard.type("Hi ");
  expect(await docText(page)).toBe("one\nHi two");
  expect(await domBlocks(page)).toEqual(["one", "Hi two"]);
  expect(await modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "p2", offset: 3 }, head: { blockId: "p2", offset: 3 } });
});

test("Enter splits a block, typing goes into the new one, Backspace joins them", async ({ page }) => {
  await select(page, ["p1", 1]);
  await page.keyboard.press("Enter");
  expect(await domBlocks(page)).toEqual(["o", "ne", "two"]);
  await page.keyboard.type("X");
  expect(await docText(page)).toBe("o\nXne\ntwo");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  expect(await docText(page)).toBe("one\ntwo");
  expect(await domBlocks(page)).toEqual(["one", "two"]);
  await page.keyboard.type("Y");
  expect(await docText(page)).toBe("oYne\ntwo");
});

test("Enter at the end makes an empty block that accepts typing", async ({ page }) => {
  await select(page, ["p2", 3]);
  await page.keyboard.press("Enter");
  expect(await domBlocks(page)).toEqual(["one", "two", ""]);
  await page.keyboard.type("three");
  expect(await docText(page)).toBe("one\ntwo\nthree");
  expect(await domBlocks(page)).toEqual(["one", "two", "three"]);
});

test("Backspace at a block start and Delete at a block end join blocks", async ({ page }) => {
  await select(page, ["p2", 0]);
  await page.keyboard.press("Backspace");
  expect(await docText(page)).toBe("onetwo");
  expect(await domBlocks(page)).toEqual(["onetwo"]);
  expect(await modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "p1", offset: 3 }, head: { blockId: "p1", offset: 3 } });
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowLeft");
  // The browser moves the caret and the model follows; Delete must not race that (once in ~4,900 runs on Firefox, #102).
  await expect.poll(() => modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "p1", offset: 3 }, head: { blockId: "p1", offset: 3 } });
  await page.keyboard.press("Delete");
  expect(await docText(page)).toBe("onetwo");
});

test("Backspace deletes a selection across blocks", async ({ page }) => {
  await select(page, ["p1", 1], ["p2", 2]);
  await page.keyboard.press("Backspace");
  expect(await docText(page)).toBe("oo");
  expect(await domBlocks(page)).toEqual(["oo"]);
});

test("arrow keys move the caret and the model follows", async ({ page }) => {
  await select(page, ["p1", 3]);
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "p2", offset: 0 }, head: { blockId: "p2", offset: 0 } });
  await page.keyboard.type("X");
  expect(await docText(page)).toBe("one\nXtwo");
});

test("selection maps both ways: DOM to model and model to DOM", async ({ page }) => {
  await select(page, ["p2", 3]);
  await page.keyboard.press("Shift+ArrowLeft");
  await page.keyboard.press("Shift+ArrowLeft");
  await expect.poll(() => modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "p2", offset: 3 }, head: { blockId: "p2", offset: 1 } });
  await select(page, ["p2", 2], ["p1", 1]);
  expect(await domSelection(page)).toEqual({ kind: "text", anchor: { blockId: "p2", offset: 2 }, head: { blockId: "p1", offset: 1 } });
  expect(await page.evaluate(() => getSelection()!.toString().replace(/\s+/g, "|"))).toBe("ne|tw");
});

test("Mod+B bolds the selection and typed text", async ({ page }) => {
  await select(page, ["p2", 0], ["p2", 3]);
  await page.keyboard.press("ControlOrMeta+b");
  await expect(page.locator('[data-block-id="p2"] strong')).toHaveText("two");
  expect(await page.evaluate(() => window.molat.controller.doc.blocks[1]!.content)).toEqual([{ text: "two", marks: [{ type: "bold" }] }]);
  await select(page, ["p1", 3]);
  await page.keyboard.press("ControlOrMeta+b");
  await page.keyboard.type("!");
  await expect(page.locator('[data-block-id="p1"] strong')).toHaveText("!");
  expect(await docText(page)).toBe("one!\ntwo");
});

test("Mod+Z undoes and Shift+Mod+Z redoes", async ({ page }) => {
  await select(page, ["p1", 3]);
  await page.keyboard.type("x");
  await page.keyboard.press("ControlOrMeta+z");
  expect(await docText(page)).toBe("one\ntwo");
  await page.keyboard.press("ControlOrMeta+Shift+z");
  expect(await docText(page)).toBe("onex\ntwo");
});

test("pastes plain text with line breaks as blocks", async ({ page }) => {
  await select(page, ["p1", 1]);
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData("text/plain", "A\nB");
    // Firefox drops clipboardData passed to a synthetic ClipboardEvent, so attach it directly.
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: data });
    document.getElementById("editor")!.dispatchEvent(event);
  });
  expect(await docText(page)).toBe("oA\nBne\ntwo");
  expect(await domBlocks(page)).toEqual(["oA", "Bne", "two"]);
  // The engine has no "paste" command yet (#38), so the view inserts the lines itself; packages/view tests the command path.
  expect((await commands(page)).slice(-3)).toEqual([{ command: "insertText", args: { text: "A" } }, { command: "splitBlock" }, { command: "insertText", args: { text: "B" } }]);
});

test("'> ' starts a quote with a line beside it, and Enter twice leaves it", async ({ page }) => {
  await select(page, ["p2", 3]);
  await page.keyboard.press("Enter");
  await page.keyboard.type("> Said once");
  const quote = page.locator("#editor blockquote");
  await expect(quote).toHaveText("Said once");
  await expect(quote).toHaveCSS("border-left-style", "solid");
  await expect(quote).toHaveCSS("border-left-width", "3px");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("After");
  await expect(quote).toHaveText("Said once");
  expect(await docText(page)).toContain("After");
});

test("a page's own quote style wins over the view's, though it comes first", async ({ page }) => {
  await page.evaluate(() => {
    const own = document.createElement("style");
    own.textContent = "blockquote { border-left: 7px solid red; padding-left: 33px; margin: 0 5px; }";
    document.head.prepend(own);
  });
  await select(page, ["p2", 3]);
  await page.keyboard.press("Enter");
  await page.keyboard.type("> Said once");
  const quote = page.locator("#editor blockquote");
  await expect(quote).toHaveText("Said once");
  await expect(quote).toHaveCSS("border-left-width", "7px");
  await expect(quote).toHaveCSS("padding-left", "33px");
  await expect(quote).toHaveCSS("margin-left", "5px");
});

for (const name of ["editing.html?doc=plain", "offline.html"]) {
  test(`tab-separated text pastes as a table on ${name.split("?")[0]}`, async ({ page, context, browserName, inputMode: mode }) => {
    test.skip(browserName !== "chromium", "Only Chromium lets tests write the system clipboard");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(`/${name}${name.includes("?") ? "&" : "?"}input=${mode}`);
    await page.locator("#editor p").last().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.evaluate(() => navigator.clipboard.writeText("Name\tPrice\nTea\t3"));
    await page.keyboard.press("ControlOrMeta+v");
    await expect(page.locator("#editor table tr")).toHaveCount(2);
    await expect(page.locator("#editor table").locator("td, th")).toHaveText(["Name", "Price", "Tea", "3"]);
  });

  test(`a paste from a web page keeps its headings, lists and bold on ${name.split("?")[0]}`, async ({ page, context, browserName, inputMode: mode }) => {
    test.skip(browserName !== "chromium", "Only Chromium lets tests write the system clipboard");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(`/${name}${name.includes("?") ? "&" : "?"}input=${mode}`);
    await page.locator("#editor p").last().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.evaluate(() => {
      const html = "<h2>Plan</h2><p>Ship <b>soon</b></p><ul><li>First</li><li>Second</li></ul>";
      return navigator.clipboard.write([new ClipboardItem({ "text/html": new Blob([html], { type: "text/html" }), "text/plain": new Blob(["Plan"], { type: "text/plain" }) })]);
    });
    await page.keyboard.press("ControlOrMeta+v");
    await expect(page.locator("#editor h2")).toHaveText("Plan");
    await expect(page.locator("#editor strong")).toHaveText("soon");
    await expect(page.locator("#editor ul > li")).toHaveText(["First", "Second"]);
  });
}

test("pastes from the real clipboard (Chromium)", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium lets tests write the system clipboard");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await select(page, ["p2", 3]);
  await page.evaluate(() => navigator.clipboard.writeText(" pasted"));
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(() => docText(page)).toBe("one\ntwo pasted");
});

test("a caret move isn't lost when someone else's edit arrives before selectionchange", async ({ page }) => {
  await select(page, ["p1", 3]);
  // In one task: the browser moves the caret, then a remote edit comes in; selectionchange fires only afterwards.
  const caret = await page.evaluate(() => {
    const { controller, view } = window.molat;
    getSelection()!.modify("move", "backward", "lineboundary");
    const before = controller.selection;
    controller.applyRemote({ ops: [{ type: "insert_inline", blockId: "p2", offset: 0, inlines: [{ text: "> " }] }], actor: { kind: "system", id: "sync" }, addToHistory: false });
    return { before, dom: view.selectionFromDOM() };
  });
  expect(caret.before).toMatchObject({ head: { blockId: "p1", offset: 3 } });
  expect(caret.dom).toMatchObject({ head: { blockId: "p1", offset: 0 } });
  await page.keyboard.type("Hi ");
  expect(await docText(page)).toBe("Hi one\n> two");
});

test("a selection extended just before someone else's Enter still covers the same text", async ({ page }) => {
  await select(page, ["p1", 1]);
  await page.evaluate(() => {
    getSelection()!.modify("extend", "forward", "lineboundary");
    window.molat.controller.applyRemote({ ops: [{ type: "split_block", blockId: "p1", offset: 2, newBlockId: "new" }], actor: { kind: "system", id: "sync" }, addToHistory: false });
  });
  const expected = { kind: "text", anchor: { blockId: "p1", offset: 1 }, head: { blockId: "new", offset: 1 } };
  await expect.poll(() => modelSelection(page)).toEqual(expected);
  expect(await domSelection(page)).toEqual(expected);
  await page.keyboard.press("Backspace");
  expect(await docText(page)).toBe("o\ntwo");
});

const wordKeys = { Backspace: "ControlOrMeta+Backspace", Delete: "ControlOrMeta+Delete" } as const;

for (const key of ["Backspace", "Delete"] as const) {
  test(`while suggesting, each Ctrl+${key} strikes one more word, and accepting gives what the same presses remove directly`, async ({ page, inputMode }) => {
    // On a Mac these shortcuts delete to the end of the line, and Option deletes a word.
    test.skip(process.platform === "darwin", "Ctrl deletes a word on Windows and Linux only");
    const left: Record<string, string[]> = {};
    for (const isSuggesting of [false, true]) {
      await openPlain(page, inputMode);
      await page.evaluate((on) => {
        window.molat.controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 3, inlines: [{ text: " two, three four five six." }] }], actor: { kind: "user", id: "e2e" } });
        window.molat.controller.run("setSuggesting", { on });
      }, isSuggesting);
      await select(page, ["p1", key === "Backspace" ? 29 : 0]);
      const seen: string[] = [];
      for (let press = 0; press < 5; press++) {
        await page.keyboard.press(wordKeys[key]);
        seen.push(await page.evaluate(() => {
          const kept = window.molat.controller.doc.blocks[0]!.content!.filter((inline) => !inline.marks?.some((mark) => mark.type === "deletion"));
          return kept.map((inline) => ("text" in inline ? inline.text : "")).join("");
        }));
      }
      left[String(isSuggesting)] = seen;
    }
    expect(new Set(left.true).size).toBe(5);
    // Punctuation beside struck text can be a press of its own; the words are the same.
    if (inputMode === "editcontext") expect(left.true).toEqual(left.false);
  });
}

test("while suggesting, Ctrl+Backspace after struck text takes the word before it", async ({ page, inputMode }) => {
  test.skip(process.platform === "darwin", "Ctrl deletes a word on Windows and Linux only");
  await openPlain(page, inputMode);
  await page.evaluate(() => {
    window.molat.controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 3, inlines: [{ text: " two three" }] }], actor: { kind: "user", id: "e2e" } });
    window.molat.controller.run("setSuggesting", { on: true });
  });
  await select(page, ["p1", 8], ["p1", 13]);
  await page.keyboard.press("Backspace");
  await page.keyboard.press("End");
  await page.keyboard.press(wordKeys.Backspace);
  await expect(page.locator("#editor del")).toHaveText(["two ", "three"]);
  await page.keyboard.press(wordKeys.Backspace);
  await expect(page.locator("#editor del").first()).toHaveText(/^one/);
});

for (const [name, doc, caret, key, left] of [
  ["Backspace", ["alpha beta ", "gamma"], 16, "Backspace", "alpha beta "],
  ["Delete", ["", "gamma", " alpha beta"], 0, "Delete", " alpha beta"],
] as const) {
  test(`with suggesting off, Ctrl+${name} beside struck text deletes that text, as any other`, async ({ page, inputMode }) => {
    test.skip(process.platform === "darwin", "Ctrl deletes a word on Windows and Linux only");
    await openPlain(page, inputMode);
    await page.evaluate((parts) => {
      const struck = { type: "deletion", attrs: { suggestion: "s1", author: { kind: "user", id: "ann" } } };
      const inlines = parts.flatMap((text, i) => (text ? [i === 1 ? { text, marks: [struck] } : { text }] : []));
      window.molat.controller.apply({ ops: [{ type: "remove_inline", blockId: "p1", offset: 0, length: 3 }, { type: "insert_inline", blockId: "p1", offset: 0, inlines }], actor: { kind: "user", id: "e2e" } });
    }, doc);
    await select(page, ["p1", caret]);
    await page.keyboard.press(wordKeys[key]);
    expect(await docText(page)).toBe(`${left}\ntwo`);
  });
}

test("while suggesting, each delete to the start of the line strikes one line of a wrapped paragraph", async ({ page, inputMode }) => {
  // Chromium's own command only moves the caret in EditContext mode on Linux.
  test.skip(inputMode !== "contenteditable", "contenteditable only");
  const words = "some words that wrap over the lines of this paragraph ".repeat(6).trim();
  const press = async (isSuggesting: boolean) => {
    await openPlain(page, inputMode);
    await page.evaluate(({ text, on }) => {
      window.molat.controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 3, inlines: [{ text }] }], actor: { kind: "user", id: "e2e" } });
      window.molat.controller.run("setSuggesting", { on });
    }, { text: words, on: isSuggesting });
    await select(page, ["p1", 3 + words.length]);
    const keys = await page.context().newCDPSession(page);
    const kept: string[] = [];
    for (let i = 0; i < 3; i++) {
      await keys.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, commands: ["deleteToBeginningOfLine"] });
      await keys.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
      kept.push(await page.evaluate(() => window.molat.controller.doc.blocks[0]!.content!.filter((inline) => !inline.marks?.some((mark) => mark.type === "deletion")).map((inline) => ("text" in inline ? inline.text : "")).join("")));
    }
    return kept;
  };
  const direct = await press(false);
  expect(new Set(direct).size).toBeGreaterThan(1);
  expect(await press(true)).toEqual(direct);
});
