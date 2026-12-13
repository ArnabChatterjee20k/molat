import { commands, docText, expect, modelSelection, openPlain, select, test } from "./fixtures.ts";

test.beforeEach(async ({ page, inputMode: mode }) => {
  await openPlain(page, mode);
});

test("IME composition commits once, without touching the model while composing (Chromium, CDP)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP Input.imeSetComposition is Chromium-only");
  await select(page, ["p1", 3]);
  const cdp = await page.context().newCDPSession(page);
  const before = (await commands(page)).length;
  await cdp.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.imeSetComposition", { text: "にほ", selectionStart: 2, selectionEnd: 2 });
  await cdp.send("Input.imeSetComposition", { text: "日本", selectionStart: 2, selectionEnd: 2 });
  // Shown on screen, not yet in the document.
  await expect(page.locator('[data-block-id="p1"]')).toHaveText("one日本");
  expect(await docText(page)).toBe("one\ntwo");
  expect((await commands(page)).slice(before)).toEqual([]);
  await cdp.send("Input.insertText", { text: "日本" });
  await expect.poll(() => docText(page)).toBe("one日本\ntwo");
  await expect(page.locator('[data-block-id="p1"]')).toHaveText("one日本");
  const ran = (await commands(page)).slice(before).filter((c) => c.command === "insertText");
  expect(ran).toEqual([{ command: "insertText", args: { text: "日本" } }]);
  expect(await modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "p1", offset: 5 }, head: { blockId: "p1", offset: 5 } });
  // Typing right after the commit lands after the composed text.
  await page.keyboard.type("!");
  expect(await docText(page)).toBe("one日本!\ntwo");
});

test("IME composition over a selection replaces it (Chromium, CDP)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP Input.imeSetComposition is Chromium-only");
  await select(page, ["p1", 1], ["p2", 1]);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "か", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.insertText", { text: "か" });
  await expect.poll(() => docText(page)).toBe("oかwo");
});

test("edits that land during a composition keep the composed text in place (Chromium, CDP)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP Input.imeSetComposition is Chromium-only");
  await select(page, ["p1", 2]);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "日", selectionStart: 1, selectionEnd: 1 });
  // A collaborator or agent edits both sides of the caret, then deletes across where it was.
  await page.evaluate(() => {
    const { controller } = window.molat;
    const actor = { kind: "agent", id: "e2e" } as const;
    controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 0, inlines: [{ text: "R" }] }], actor, addToHistory: false });
    controller.apply({ ops: [{ type: "insert_inline", blockId: "p1", offset: 4, inlines: [{ text: "S" }] }], actor, addToHistory: false });
  });
  if ((await page.evaluate(() => window.molat.view.inputMode)) === "editcontext") {
    // EditContext draws the composition, so others' edits show around it straight away.
    await expect(page.locator('[data-block-id="p1"]')).toHaveText("Ron日eS");
  }
  await cdp.send("Input.insertText", { text: "日" });
  await expect.poll(() => docText(page)).toBe("Ron日eS\ntwo");
  await expect(page.locator('[data-block-id="p1"]')).toHaveText("Ron日eS");

  await select(page, ["p2", 2]);
  await cdp.send("Input.imeSetComposition", { text: "本", selectionStart: 1, selectionEnd: 1 });
  await page.evaluate(() => {
    window.molat.controller.apply({ ops: [{ type: "remove_inline", blockId: "p2", offset: 1, length: 2 }], actor: { kind: "agent", id: "e2e" }, addToHistory: false });
  });
  await cdp.send("Input.insertText", { text: "本" });
  await expect.poll(() => docText(page)).toBe("Ron日eS\nt本");
  await expect(page.locator('[data-block-id="p2"]')).toHaveText("t本");
});

test("composing over a selected block replaces it, like typing (Chromium, CDP)", async ({ page, browserName, inputMode: mode }) => {
  test.skip(browserName !== "chromium", "CDP Input.imeSetComposition is Chromium-only");
  await page.goto(`/editing.html?input=${mode}`);
  await page.waitForFunction(() => !!window.molat);
  await page.evaluate(() => {
    window.molat.view.focus();
    window.molat.controller.apply({ ops: [], actor: { kind: "user", id: "e2e" }, selectionAfter: { kind: "blocks", blockIds: ["rule"] } });
  });
  const cdp = await page.context().newCDPSession(page);
  // A real IME: the key goes to it first (keyCode 229), then the composition grows over several keystrokes.
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", windowsVirtualKeyCode: 229, key: "Process", code: "KeyN" });
  for (const step of ["n", "に", "にh", "にほ", "にほn", "にほん", "日本"]) {
    await cdp.send("Input.imeSetComposition", { text: step, selectionStart: step.length, selectionEnd: step.length });
  }
  await cdp.send("Input.insertText", { text: "日本" });
  // The divider is replaced by a new paragraph holding the text, where the divider was (#265).
  await expect.poll(() => page.evaluate(() => window.molat.controller.doc.blocks.map((b) => b.type))).toEqual(["heading", "paragraph", "paragraph", "bullet_list", "paragraph", "paragraph"]);
  const typed = await page.evaluate(() => window.molat.controller.doc.blocks[4]!);
  expect(typed.content).toEqual([{ text: "日本" }]);
  expect(await page.evaluate(() => window.molat.controller.doc.blocks[5]!.id)).toBe("last");
  await expect.poll(() => docText(page)).toContain("\nSecond item\n日本\nLast paragraph.");
  await expect(page.locator('[data-block-id="li2p"]')).toHaveText("Second item");
  await expect(page.locator(`[data-block-id="${typed.id}"]`)).toHaveText("日本");
  expect(await modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: typed.id, offset: 2 }, head: { blockId: typed.id, offset: 2 } });
  await expect(page.locator("#editor hr")).toHaveCount(0);
  const ran = (await commands(page)).filter((c) => c.command === "insertText");
  expect(ran).toEqual([{ command: "insertText", args: { text: "日本" } }]);
});

test("an IME key that types nothing (Shift, mode keys) keeps the selection (Chromium, CDP)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP key events with keyCode 229 are Chromium-only");
  await select(page, ["p1", 1], ["p1", 3]);
  const cdp = await page.context().newCDPSession(page);
  for (const code of ["ShiftLeft", "Lang1", "Convert"]) {
    await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", windowsVirtualKeyCode: 229, key: "Process", code });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", windowsVirtualKeyCode: 229, key: "Process", code });
  }
  expect(await docText(page)).toBe("one\ntwo");
  expect(await modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "p1", offset: 1 }, head: { blockId: "p1", offset: 3 } });
});

test("a cancelled composition leaves the document unchanged (Chromium, CDP)", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "CDP Input.imeSetComposition is Chromium-only");
  await select(page, ["p2", 1]);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "x", selectionStart: 1, selectionEnd: 1 });
  await cdp.send("Input.imeSetComposition", { text: "", selectionStart: 0, selectionEnd: 0 });
  await page.keyboard.type("!");
  await expect.poll(() => docText(page)).toBe("one\nt!wo");
  await expect(page.locator('[data-block-id="p2"]')).toHaveText("t!wo");
});

test("composition events in contenteditable commit what the IME left in the DOM (Firefox, WebKit)", async ({ page, browserName }) => {
  test.skip(browserName === "chromium", "Chromium runs the real IME through CDP above");
  // No IME automation in these engines: replay the events and DOM edits a browser makes while composing.
  await select(page, ["p1", 3]);
  await page.evaluate(async () => {
    const editor = document.getElementById("editor")!;
    const p = editor.querySelector('[data-block-id="p1"]')!;
    editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    const text = p.firstChild as Text;
    for (const step of ["に", "にほ", "日本"]) {
      editor.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: step }));
      text.data = "one" + step;
      getSelection()!.collapse(text, text.length);
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", data: step, isComposing: true }));
    }
    editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "日本" }));
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(await docText(page)).toBe("one日本\ntwo");
  await expect(page.locator('[data-block-id="p1"]')).toHaveText("one日本");
  expect((await commands(page)).filter((c) => c.command === "insertText")).toEqual([{ command: "insertText", args: { text: "日本" } }]);
});
