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

test("Backspace at a block start and Delete at a block end join blocks", async ({ page }, testInfo) => {
  // TEMPORARY instrumentation for #102; removed before merge.
  await page.evaluate(() => {
    const w = window as unknown as { probeLog: string[]; molat: any };
    w.probeLog = [];
    const dom = () => {
      const s = document.getSelection();
      const n = s?.focusNode;
      const name = n ? (n.nodeType === 3 ? `#text"${n.textContent}"` : (n as Element).tagName) : "null";
      const blocks = [...document.querySelectorAll("[data-block-id]")].map((b) => `${b.getAttribute("data-block-id")}:${(b as any).checkVisibility?.({ contentVisibilityAuto: true })}`).join(",");
      return `${name}@${s?.focusOffset} view=${JSON.stringify(w.molat.view.selectionFromDOM())} visible=[${blocks}]`;
    };
    for (const t of ["keydown", "beforeinput", "keyup"])
      document.addEventListener(t, (e: any) => w.probeLog.push(`${performance.now().toFixed(1)} ${t} ${e.key ?? e.inputType ?? ""} dom=${dom()} model=${JSON.stringify(w.molat.controller.selection)}`), true);
    document.addEventListener("selectionchange", () => w.probeLog.push(`${performance.now().toFixed(1)} selectionchange dom=${dom()}`), true);
  });
  try {
    await joinBlocks(page);
  } catch (error) {
    const log = await page.evaluate(() => (window as any).probeLog.join("\n"));
    console.log(`FAIL editing:43\n${log}`);
    await testInfo.attach("probe-log", { body: log, contentType: "text/plain" });
    throw error;
  }
});

async function joinBlocks(page: import("@playwright/test").Page) {
  await select(page, ["p2", 0]);
  await page.keyboard.press("Backspace");
  expect(await docText(page)).toBe("onetwo");
  expect(await domBlocks(page)).toEqual(["onetwo"]);
  expect(await modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "p1", offset: 3 }, head: { blockId: "p1", offset: 3 } });
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Delete");
  expect(await docText(page)).toBe("onetwo");
}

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
  expect((await commands(page)).at(-1)).toEqual({ command: "paste", args: { html: "", text: "A\nB" } });
});

test("pastes from the real clipboard (Chromium)", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "Only Chromium lets tests write the system clipboard");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await select(page, ["p2", 3]);
  await page.evaluate(() => navigator.clipboard.writeText(" pasted"));
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(() => docText(page)).toBe("one\ntwo pasted");
});
