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
