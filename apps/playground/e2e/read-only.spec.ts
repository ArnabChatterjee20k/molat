// Read-only mode in a real browser: what the browser itself does with keys, links, selection and focus.
import type { Locator, Page } from "@playwright/test";
import { commands, docText, expect, modelSelection, openPlain, select, test } from "./fixtures.ts";

const range = (blockId: string, from: number, to: number) => ({ kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } });
const setReadOnly = (page: Page, isReadOnly: boolean) => page.evaluate((value) => window.molat.view.setReadOnly(value), isReadOnly);

test("typing, deleting, cutting, pasting, dropping and undoing change nothing; copying works", async ({ page, inputMode, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openPlain(page, inputMode);
  await select(page, ["p1", 3]);
  await page.keyboard.type("!");
  await setReadOnly(page, true);
  await select(page, ["p1", 0], ["p1", 3]);
  await page.keyboard.press("ControlOrMeta+c");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("one");
  for (const key of ["x", "Enter", "Backspace", "Delete", "ControlOrMeta+x", "ControlOrMeta+v", "ControlOrMeta+z", "ControlOrMeta+b"]) await page.keyboard.press(key);
  await page.locator('#editor [data-block-id="p1"]').dragTo(page.locator('#editor [data-block-id="p2"]'));
  expect(await docText(page)).toBe("one!\ntwo");
  await expect(page.locator("#editor")).toHaveText("one!two");
});

test("switching keeps the selection and the focus, and the next key types over it again", async ({ page, inputMode }) => {
  await openPlain(page, inputMode);
  await select(page, ["p1", 1], ["p1", 2]);
  await setReadOnly(page, true);
  await expect(page.locator("#editor")).toBeFocused();
  expect(await modelSelection(page)).toEqual(range("p1", 1, 2));
  expect(await page.evaluate(() => getSelection()!.toString())).toBe("n");
  await page.keyboard.type("x");
  await setReadOnly(page, false);
  await expect(page.locator("#editor")).toBeFocused();
  await page.keyboard.type("X");
  expect(await docText(page)).toBe("oXe\ntwo");
});

test("text is selected with the mouse and the keyboard, and Mod+A stays in the text", async ({ page, inputMode }) => {
  await openPlain(page, inputMode);
  await setReadOnly(page, true);
  await page.locator('#editor [data-block-id="p2"]').dblclick({ position: { x: 5, y: 10 } });
  await expect.poll(() => modelSelection(page)).toEqual(range("p2", 0, 3));
  await select(page, ["p1", 1]);
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowRight");
  await expect.poll(() => modelSelection(page)).toEqual(range("p1", 1, 3));
  await page.keyboard.press("ControlOrMeta+a");
  await expect.poll(() => modelSelection(page)).toEqual({ kind: "text", anchor: { blockId: "p1", offset: 0 }, head: { blockId: "p2", offset: 3 } });
  expect((await commands(page)).map((call) => call.command)).toEqual(["selectAll"]);
});

test("a link opens with a click and can be reached with Tab", async ({ page, inputMode }) => {
  await page.route("https://example.com/**", (route) => route.fulfill({ contentType: "text/html", body: "<title>There</title>" }));
  await page.goto(`/editing.html?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molat);
  await setReadOnly(page, true);
  await page.evaluate(() => window.molat.view.focus());
  await page.keyboard.press("Tab");
  const link = page.locator("#editor a");
  await expect(link).toBeFocused();
  await link.click();
  await expect(page).toHaveTitle("There");
});

test("in the demo, Ana's read-only pane disables its controls and still shows Ben's edits", async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  const anas = page.locator("section.pane:has(#pane-a)");
  const bold = anas.locator("molat-toolbar").getByRole("button", { name: "Bold" });
  await anas.locator('[data-block-id="start"]').click();
  await expect(bold).not.toHaveAttribute("aria-disabled", "true");
  await page.getByLabel("Read-only").check();
  await expect(bold).toHaveAttribute("aria-disabled", "true");
  const surface = page.locator("#pane-a .molat-editor-surface");
  await expect(surface).toHaveAttribute("aria-readonly", "true");
  await surface.locator('[data-block-id="start"]').click();
  await page.keyboard.type("/ nothing");
  await expect(page.locator(".molat-slash-menu-content:visible")).toBeHidden();
  await page.locator('#pane-b [data-block-id="start"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type("from Ben");
  await expect(surface.locator('[data-block-id="start"]')).toHaveText("Start writing here: from Ben");
  await page.getByLabel("Read-only").uncheck();
  await expect(bold).not.toHaveAttribute("aria-disabled", "true");
  await surface.locator('[data-block-id="start"]').click();
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await expect(surface.locator('[data-block-id="start"]')).toHaveText("Start writing here: from Ben!");
});

test("menus that are open when the text becomes read-only close, and the focus is in the text", async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  const setReadOnly = (isReadOnly: boolean) => page.evaluate((value) => void (document.querySelector<HTMLElement & { readOnly: boolean }>("#pane-a")!.readOnly = value), isReadOnly);
  const surface = page.locator("#pane-a .molat-editor-surface");
  const line = surface.locator('[data-block-id="start"]');
  const switchAndCheck = async (menu: Locator) => {
    await expect(menu).toBeVisible();
    await setReadOnly(true);
    await expect(menu).toBeHidden();
    // Long enough for a popup that hands the focus back late.
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
    await expect(surface).toBeFocused();
    await setReadOnly(false);
  };

  await line.click();
  await page.keyboard.press("End");
  await page.keyboard.type("/hea");
  await switchAndCheck(page.locator(".molat-slash-menu-content:visible"));

  await page.locator("section.pane:has(#pane-a) molat-toolbar").getByRole("combobox", { name: "Block type" }).click();
  await switchAndCheck(page.getByRole("option", { name: "Heading 1" }));

  await line.dblclick({ position: { x: 20, y: 10 } });
  const bubble = page.locator(".molat-bubble-menu-content:visible");
  await expect(bubble).toBeVisible();
  await page.keyboard.press("Alt+F10");
  await expect(bubble.locator(":focus")).toHaveCount(1);
  await switchAndCheck(bubble);
  // The word is still selected.
  await expect(bubble).toBeVisible();

  // They all work again.
  await line.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" /hea");
  await expect(page.locator(".molat-slash-menu-content:visible")).toBeVisible();
});

test("switching during a composition keeps the text composed so far, once (Chromium, CDP)", async ({ page, inputMode, browserName }) => {
  test.skip(browserName !== "chromium", "CDP Input.imeSetComposition is Chromium-only");
  await openPlain(page, inputMode);
  await select(page, ["p1", 3]);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "にほ", selectionStart: 2, selectionEnd: 2 });
  await expect(page.locator('[data-block-id="p1"]')).toHaveText("oneにほ");
  await setReadOnly(page, true);
  await cdp.send("Input.insertText", { text: "日本" });
  expect(await docText(page)).toBe("oneにほ\ntwo");
  await expect(page.locator("#editor")).toHaveText("oneにほtwo");
  await setReadOnly(page, false);
  await page.keyboard.type("!");
  expect(await docText(page)).toBe("oneにほ!\ntwo");
});
