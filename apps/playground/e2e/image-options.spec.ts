// The options of an image in the demo, in a real browser: size, place, caption, alt text, another picture, and the same for both people.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

/** The attrs of the demo's picture in one person's document, or null once it is gone. */
const attrsIn = (page: Page, pane: "a" | "b" = "b") =>
  page.evaluate((pane) => ({ ...window.molatDemo[pane].doc.blocks.find((block) => block.id === "photo")?.attrs }), pane);

const pane = (page: Page) => page.locator("section.pane:has(#pane-a)");
const picture = (page: Page) => page.locator("#pane-a [data-block-id=photo] img");
const caption = (page: Page) => page.locator("#pane-a [data-block-id=photo] figcaption");
const options = (page: Page) => pane(page).getByRole("button", { name: "Image options" });
const slider = (page: Page) => pane(page).getByRole("slider", { name: "Image width" });
const widthOf = async (page: Page) => Math.round((await picture(page).boundingBox())!.width);

/** Puts the caret in the empty line after the picture and arrows up to it. */
async function arrowToPicture(page: Page) {
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const start = { blockId: "end", offset: 0 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: start, head: start } });
  });
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => page.evaluate(() => window.molatDemo.a.selection)).toEqual({ kind: "blocks", blockIds: ["photo"] });
  await expect(slider(page)).toBeVisible();
}

/** Opens the picture's menu with the keyboard and picks an entry by typing the start of its name. */
async function pick(page: Page, name: string) {
  await page.keyboard.press("Alt+F10");
  await expect(page.getByRole("menuitem", { name: "Resize" })).toBeVisible();
  await page.keyboard.type(name.toLowerCase());
  await expect(page.locator(":focus")).toHaveText(new RegExp(`^${name}`));
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Resize" })).toBeHidden();
}

test.beforeEach(async ({ page, inputMode }) => {
  // Before the page opens: Chrome can drop a request that is made soon after the first route is added (#1183).
  await page.route("**/tall.svg", (route) => route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"/>` }));
  await page.route("**/gone.png", (route) => route.fulfill({ status: 404 }));
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

test("Alt+F10 right after a click on the picture opens its options, also when the page is slow to draw", async ({ page }) => {
  await picture(page).scrollIntoViewIfNeeded();
  await page.evaluate(() => {
    const draw = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => draw(() => setTimeout(() => callback(performance.now()), 500));
  });
  const { x, y, width, height } = (await picture(page).boundingBox())!;
  await page.mouse.click(x + width / 2, y + height / 2);
  await page.keyboard.press("Alt+F10");
  await expect(page.getByRole("menuitem", { name: "Resize" })).toBeVisible();
});

test("dragging a handle resizes the picture in its own shape, live, in one undo step", async ({ page }) => {
  await picture(page).click();
  await expect(slider(page)).toBeVisible();
  const handle = (await pane(page).locator(".molat-image-handle[data-side=right]").boundingBox())!;
  const [x, y] = [handle.x + handle.width / 2, handle.y + handle.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 40, y + 5, { steps: 4 });
  // A centered picture shrinks on both sides, so the edge stays under the pointer.
  expect(await widthOf(page)).toBe(240);
  expect(await attrsIn(page)).toMatchObject({ width: 320 });
  await page.mouse.up();
  await expect.poll(() => attrsIn(page)).toMatchObject({ width: 240, height: 135 });
  expect(await widthOf(page)).toBe(240);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => attrsIn(page)).toMatchObject({ width: 320, height: 180 });

  // Never past the text column, and Escape gives up a drag.
  const column = await page.locator("#pane-a [data-block-id=start]").evaluate((line) => line.clientWidth);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 600, y, { steps: 4 });
  expect(await widthOf(page)).toBe(column);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  expect(await widthOf(page)).toBe(320);
  expect(await attrsIn(page, "a")).toMatchObject({ width: 320 });
});

test("the handles never show away from the picture, however late the page draws", async ({ page }) => {
  await page.evaluate(() => {
    const draw = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => window.setTimeout(() => draw(callback), 300);
  });
  await picture(page).click();
  await expect(slider(page)).toBeVisible();
  const [handle, box] = [(await slider(page).boundingBox())!, (await picture(page).boundingBox())!];
  expect(Math.abs(handle.x + handle.width - box.x - box.width)).toBeLessThan(2);
});

test("everything with the keyboard alone: size, place, caption and alt text", async ({ page }) => {
  await arrowToPicture(page);
  await pick(page, "Resize");
  await expect(slider(page)).toBeFocused();
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
  await expect(slider(page)).toHaveAttribute("aria-valuenow", "290");
  await page.keyboard.press("Shift+ArrowLeft");
  expect(await widthOf(page)).toBe(240);
  expect(await attrsIn(page)).toMatchObject({ width: 320 });
  await page.keyboard.press("Enter");
  await expect.poll(() => attrsIn(page)).toMatchObject({ width: 240, height: 135 });

  await page.keyboard.press("Alt+F10");
  await page.keyboard.type("rig");
  await page.keyboard.press("Enter");
  await expect.poll(() => attrsIn(page)).toMatchObject({ align: "right" });

  await pick(page, "Edit caption");
  await expect(page.getByRole("textbox", { name: "Caption" })).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Hills at dusk");
  // The caption's line follows what is typed.
  await expect(caption(page)).toHaveText("Hills at dusk");
  await page.keyboard.press("Enter");
  await expect.poll(() => attrsIn(page)).toMatchObject({ caption: "Hills at dusk" });
  await expect(caption(page)).toBeVisible();

  await pick(page, "Alt text");
  const alt = page.getByRole("textbox", { name: "Alt text" });
  await expect(alt).toBeFocused();
  // Opened with a key, it doesn't move.
  await expect(page.locator(".molat-image-alt[data-molat-instant]")).toHaveCount(1);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Dark hills");
  await page.keyboard.press("Enter");
  await expect(alt).toBeHidden();
  await expect.poll(() => attrsIn(page)).toMatchObject({ alt: "Dark hills" });

  // Focus is back in the text each time: four undo steps take all of it back.
  for (let i = 0; i < 4; i++) await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => attrsIn(page)).toEqual({ src: "./hills.svg", alt: "Green hills under a low sun", width: 320, height: 180, align: "center", caption: expect.stringMatching(/^Click/) });
});

test("a caption is typed where it stands: a click on it, and an empty one goes away", async ({ page }) => {
  await caption(page).click();
  const field = page.getByRole("textbox", { name: "Caption" });
  await expect(field).toBeFocused();
  const [line, typed] = [(await caption(page).boundingBox())!, (await field.boundingBox())!];
  expect(Math.abs(line.y - typed.y) + Math.abs(line.x - typed.x)).toBeLessThan(1);
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  // Clicking elsewhere keeps what was typed.
  await page.locator("#pane-a [data-block-id=start]").click();
  await expect.poll(async () => "caption" in (await attrsIn(page))).toBe(false);
  await expect(caption(page)).toHaveCount(0);
});

test.describe("typing for an edit of the picture before its field has loaded (#1237)", () => {
  /** Opens the page with the field's code held back. Returns what lets it through, or fails it. */
  async function openHeldBack(page: Page, inputMode: string): Promise<(ending: "loads" | "fails") => void> {
    let end!: (ending: "loads" | "fails") => void;
    const ending = new Promise<"loads" | "fails">((resolve) => (end = resolve));
    await page.route(/image-tools/, async (route) => ((await ending) === "loads" ? route.continue() : route.abort()));
    await page.goto(`/?input=${inputMode}`);
    await expect(caption(page)).toBeVisible();
    return end;
  }
  const blockCount = (page: Page) => page.evaluate(() => window.molatDemo.a.doc.blocks.length);
  const field = (page: Page) => page.getByRole("textbox", { name: "Caption" });

  test("after a click on the caption it goes on in the field, with the caret where it was", async ({ page, inputMode }) => {
    const end = await openHeldBack(page, inputMode);
    const count = await blockCount(page);
    await caption(page).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Hill dusk");
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft");
    end("loads");
    await expect(page.locator(".molat-image-caption")).toBeFocused();
    await expect(field(page)).toHaveValue("Hill dusk");
    await page.keyboard.type("s at");
    await expect(caption(page)).toHaveText("Hills at dusk");
    await page.keyboard.press("Enter");
    await expect.poll(() => attrsIn(page)).toMatchObject({ caption: "Hills at dusk" });
    expect(await blockCount(page)).toBe(count);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => attrsIn(page)).toMatchObject({ caption: expect.stringMatching(/^Click/) });
  });

  for (const [how, leave] of [
    ["Enter", (page: Page) => page.keyboard.press("Enter")],
    ["a click elsewhere", (page: Page) => page.locator("#pane-a [data-block-id=start]").click()],
  ] as const) {
    test(`is saved by ${how}, and the field doesn't open afterwards`, async ({ page, inputMode }) => {
      const end = await openHeldBack(page, inputMode);
      const count = await blockCount(page);
      await caption(page).click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("Dusk");
      await leave(page);
      await expect.poll(() => attrsIn(page)).toMatchObject({ caption: "Dusk" });
      const loaded = page.waitForResponse(/image-tools/);
      end("loads");
      await loaded;
      await page.waitForTimeout(300);
      await expect(field(page)).toHaveCount(0);
      expect(await blockCount(page)).toBe(count);
    });
  }

  test("is saved when the field can't load", async ({ page, inputMode }) => {
    const end = await openHeldBack(page, inputMode);
    const count = await blockCount(page);
    await caption(page).click();
    await page.keyboard.press("ControlOrMeta+a");
    const failed = page.waitForEvent("requestfailed", (request) => /image-tools/.test(request.url()));
    end("fails");
    await failed;
    await page.keyboard.type("Dusk");
    await page.keyboard.press("Enter");
    await expect.poll(() => attrsIn(page)).toMatchObject({ caption: "Dusk" });
    expect(await blockCount(page)).toBe(count);
  });

  for (const [entry, name, attr] of [["Alt text", "Alt text", "alt"], ["Edit caption", "Caption", "caption"]] as const) {
    test(`after ${entry} in the menu it goes on in the field, and never in the document`, async ({ page, inputMode }) => {
      const end = await openHeldBack(page, inputMode);
      const count = await blockCount(page);
      await picture(page).click();
      await options(page).click();
      await page.getByRole("menuitem", { name: entry }).click();
      const field = page.getByRole("textbox", { name, exact: true });
      await expect(field).toBeFocused();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type("Hill dusk");
      for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft");
      end("loads");
      await expect(page.locator(attr === "alt" ? ".molat-image-alt input" : ".molat-image-caption")).toBeFocused();
      await expect(field).toHaveCount(1);
      await page.keyboard.type("s at");
      await expect(field).toHaveValue("Hills at dusk");
      await page.keyboard.press("Enter");
      await expect.poll(() => attrsIn(page)).toMatchObject({ [attr]: "Hills at dusk" });
      expect(await blockCount(page)).toBe(count);
    });
  }

  test("after Resize in the menu it does nothing until the handle has the focus", async ({ page, inputMode }) => {
    const end = await openHeldBack(page, inputMode);
    const before = await attrsIn(page);
    const count = await blockCount(page);
    await picture(page).click();
    await options(page).click();
    await page.getByRole("menuitem", { name: "Resize" }).click();
    await expect(page.getByRole("textbox", { name: "Image width" })).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("Dusk");
    await page.keyboard.press("Backspace");
    end("loads");
    await expect(slider(page)).toBeFocused();
    expect(await blockCount(page)).toBe(count);
    expect(await attrsIn(page)).toEqual(before);
  });

  test("Replace in the menu asks for a picture at once", async ({ page, inputMode }) => {
    await openHeldBack(page, inputMode);
    await picture(page).click();
    await options(page).click();
    await page.getByRole("menuitem", { name: "Replace" }).click();
    await expect(page.locator(".molat-prompt-input:focus")).toHaveCount(1);
  });

  test("Escape leaves the alt text as it was, and Enter saves it when the field can't load", async ({ page, inputMode }) => {
    const end = await openHeldBack(page, inputMode);
    await picture(page).click();
    const typeAlt = async (text: string, key: string) => {
      await options(page).click();
      await page.getByRole("menuitem", { name: "Alt text" }).click();
      await page.keyboard.press("ControlOrMeta+a");
      await page.keyboard.type(text);
      await page.keyboard.press(key);
      await expect(page.locator("#pane-a .molat-view")).toBeFocused();
    };
    await typeAlt("Not this", "Escape");
    expect(await attrsIn(page)).toMatchObject({ alt: "Green hills under a low sun" });
    end("fails");
    await typeAlt("Dusk", "Enter");
    await expect.poll(() => attrsIn(page)).toMatchObject({ alt: "Dusk" });
  });

  test("a word still being composed is finished first", async ({ page, inputMode }) => {
    const end = await openHeldBack(page, inputMode);
    await caption(page).click();
    await page.keyboard.press("ControlOrMeta+a");
    const input = await page.context().newCDPSession(page);
    await input.send("Input.imeSetComposition", { text: "にほ", selectionStart: 2, selectionEnd: 2 });
    const loaded = page.waitForResponse(/image-tools/);
    end("loads");
    await loaded;
    await page.waitForTimeout(300);
    await expect(page.locator(".molat-image-caption")).toBeHidden();
    await input.send("Input.insertText", { text: "日本" });
    await expect(page.locator(".molat-image-caption")).toBeFocused();
    await page.keyboard.type("!");
    await page.keyboard.press("Enter");
    await expect.poll(() => attrsIn(page)).toMatchObject({ caption: "日本!" });
  });

  test.describe("in the alt text", () => {
    async function chooseAlt(page: Page) {
      await picture(page).click();
      await options(page).click();
      await page.getByRole("menuitem", { name: "Alt text" }).click();
      await expect(page.getByRole("textbox", { name: "Alt text" })).toBeFocused();
    }
    const input = (page: Page) => page.locator(".molat-image-alt input");

    test("replaces the old text, before and after the field has loaded", async ({ page, inputMode }) => {
      const end = await openHeldBack(page, inputMode);
      await chooseAlt(page);
      await page.keyboard.type("Du");
      end("loads");
      await expect(input(page)).toBeFocused();
      await page.keyboard.type("sk");
      await expect(input(page)).toHaveValue("Dusk");
    });

    test("replaces the old text when the field loads first", async ({ page, inputMode }) => {
      const end = await openHeldBack(page, inputMode);
      await chooseAlt(page);
      end("loads");
      await expect(input(page)).toBeFocused();
      await page.keyboard.type("Dusk");
      await expect(input(page)).toHaveValue("Dusk");
    });

    test("stays when the window loses the focus for a while, and on Tab", async ({ page, inputMode }) => {
      const end = await openHeldBack(page, inputMode);
      await chooseAlt(page);
      await page.keyboard.type("Dusk");
      await page.keyboard.press("Tab");
      // What the browser does for another tab or window: the field stays the active element.
      await page.evaluate(() => {
        document.hasFocus = () => false;
        document.activeElement!.dispatchEvent(new FocusEvent("blur"));
      });
      const loaded = page.waitForResponse(/image-tools/);
      end("loads");
      await loaded;
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        document.hasFocus = () => true;
        document.activeElement!.dispatchEvent(new FocusEvent("focus"));
      });
      await expect(input(page)).toBeFocused();
      await expect(input(page)).toHaveValue("Dusk");
    });

    test("is saved by Tab when the field can't load", async ({ page, inputMode }) => {
      const end = await openHeldBack(page, inputMode);
      await chooseAlt(page);
      const failed = page.waitForEvent("requestfailed", (request) => /image-tools/.test(request.url()));
      end("fails");
      await failed;
      await page.keyboard.type("Dusk");
      await page.keyboard.press("Tab");
      await expect.poll(() => attrsIn(page)).toMatchObject({ alt: "Dusk" });
      await expect(page.getByRole("textbox", { name: "Alt text" })).toHaveCount(0);
    });

    // The page hears of the failure some time after the browser does: each key can come before it or after.
    const keys = ["D", "u", "s", "k", "Tab"];
    for (const before of keys.keys()) {
      test(`is saved by Tab when loading fails after ${before + 1} of the 5 keys`, async ({ page, inputMode }) => {
        const end = await openHeldBack(page, inputMode);
        const count = await blockCount(page);
        await chooseAlt(page);
        for (const key of keys.slice(0, before + 1)) await page.keyboard.press(key);
        end("fails");
        const left = keys.slice(before + 1);
        if (left.length > 0) await expect(page.locator("textarea[data-is-alone]")).toBeFocused();
        for (const key of left) await page.keyboard.press(key);
        await expect.poll(() => attrsIn(page)).toMatchObject({ alt: "Dusk" });
        await expect(page.getByRole("textbox", { name: "Alt text" })).toHaveCount(0);
        expect(await blockCount(page)).toBe(count);
      });
    }

    test("stays open when loading fails after Tab and more typing", async ({ page, inputMode }) => {
      const end = await openHeldBack(page, inputMode);
      const count = await blockCount(page);
      await chooseAlt(page);
      await page.keyboard.type("Du");
      await page.keyboard.press("Tab");
      await page.keyboard.type("s");
      end("fails");
      await expect(page.locator("textarea[data-is-alone]")).toBeFocused();
      await page.keyboard.type("k");
      await page.keyboard.press("Enter");
      await expect.poll(() => attrsIn(page)).toMatchObject({ alt: "Dusk" });
      expect(await blockCount(page)).toBe(count);
    });

    test("stays when Resize was chosen first and neither can load", async ({ page, inputMode }) => {
      const end = await openHeldBack(page, inputMode);
      const count = await blockCount(page);
      await picture(page).click();
      await options(page).click();
      await page.getByRole("menuitem", { name: "Resize" }).click();
      await expect(page.getByRole("textbox", { name: "Image width" })).toBeFocused();
      await chooseAlt(page);
      await page.keyboard.type("Du");
      end("fails");
      await expect(page.locator("textarea[data-is-alone]")).toBeFocused();
      await page.keyboard.type("sk");
      await page.keyboard.press("Enter");
      await expect.poll(() => attrsIn(page)).toMatchObject({ alt: "Dusk" });
      expect(await blockCount(page)).toBe(count);
    });

    test("keeps two pasted lines apart", async ({ page, inputMode, context }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      const end = await openHeldBack(page, inputMode);
      await chooseAlt(page);
      await page.evaluate(() => navigator.clipboard.writeText("one\ntwo"));
      await page.keyboard.press("ControlOrMeta+v");
      end("loads");
      await expect(input(page)).toBeFocused();
      await expect(input(page)).toHaveValue("one two");
    });
  });

  test("starts at the end of the caption", async ({ page, inputMode }) => {
    const end = await openHeldBack(page, inputMode);
    await caption(page).click();
    await page.keyboard.type(" Or");
    end("loads");
    await expect(page.locator(".molat-image-caption")).toBeFocused();
    await page.keyboard.type(" not.");
    await page.keyboard.press("Enter");
    await expect.poll(() => attrsIn(page)).toMatchObject({ caption: "Click the picture to resize it, align it or change this caption. Or not." });
  });

  test("a second word started right after the first is finished too", async ({ page, inputMode }) => {
    const end = await openHeldBack(page, inputMode);
    await caption(page).click();
    await page.keyboard.press("ControlOrMeta+a");
    const early = page.getByRole("textbox", { name: "Caption" });
    // The events of an input method alone: the next word starts in the same moment the first one ends.
    await early.evaluate((field) => field.dispatchEvent(new CompositionEvent("compositionstart")));
    const loaded = page.waitForResponse(/image-tools/);
    end("loads");
    await loaded;
    await page.waitForTimeout(300);
    await early.evaluate((field) => {
      field.dispatchEvent(new CompositionEvent("compositionend"));
      field.dispatchEvent(new CompositionEvent("compositionstart"));
    });
    await page.waitForTimeout(100);
    await expect(page.locator(".molat-image-caption")).toBeHidden();
    await early.evaluate((field) => field.dispatchEvent(new CompositionEvent("compositionend")));
    await expect(page.locator(".molat-image-caption")).toBeFocused();
  });

  for (const [entry, name, attr] of [["Edit caption", "Caption", "caption"], ["Alt text", "Alt text", "alt"]] as const) {
    test(`${entry}: someone else's change stays when nothing was typed`, async ({ page, inputMode }) => {
      const end = await openHeldBack(page, inputMode);
      await picture(page).click();
      await options(page).click();
      await page.getByRole("menuitem", { name: entry }).click();
      const field = page.getByRole("textbox", { name, exact: true });
      await expect(field).toBeFocused();
      await page.evaluate((attr) => window.molatDemo.b.run("setBlockAttrs", { blockId: "photo", attrs: { [attr]: "Ben's" } }), attr);
      await expect.poll(() => attrsIn(page, "a")).toMatchObject({ [attr]: "Ben's" });
      end("loads");
      await expect(page.locator(attr === "alt" ? ".molat-image-alt input" : ".molat-image-caption")).toBeFocused();
      await expect(field).toHaveValue("Ben's");
      await page.keyboard.press("Enter");
      await expect(field).toHaveCount(0);
      for (const pane of ["a", "b"] as const) expect(await attrsIn(page, pane)).toMatchObject({ [attr]: "Ben's" });
    });
  }

  test("is let go when someone else takes the picture away", async ({ page, inputMode }) => {
    const end = await openHeldBack(page, inputMode);
    const count = await blockCount(page);
    await caption(page).click();
    await page.keyboard.type("Dusk");
    await page.evaluate(() => {
      const b = window.molatDemo.b;
      b.apply({ ops: [{ type: "remove_block", blockId: "photo" }], actor: b.actor });
    });
    await expect(field(page)).toHaveCount(0);
    await expect(page.locator("#pane-a .molat-view")).toBeFocused();
    end("loads");
    expect(await blockCount(page)).toBe(count - 1);
  });
});

test("Ben's change to the picture stays while Ana types its caption", async ({ page }) => {
  await caption(page).click();
  await expect(page.getByRole("textbox", { name: "Caption" })).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("Ana's");
  await page.evaluate(() => window.molatDemo.b.run("setBlockAttrs", { blockId: "photo", attrs: { width: 200, height: 113, align: "left" } }));
  await page.keyboard.type(" words");
  await page.keyboard.press("Enter");
  for (const pane of ["a", "b"] as const) await expect.poll(() => attrsIn(page, pane)).toMatchObject({ caption: "Ana's words", width: 200, align: "left" });
});

test("another picture by link keeps the width, the caption and the alt text; Remove takes it away", async ({ page }) => {
  await picture(page).click();
  await options(page).click();
  await page.getByRole("menuitem", { name: "Replace" }).click();
  await page.getByLabel("Paste an image link").fill("/tall.svg");
  await page.keyboard.press("Enter");
  await expect.poll(() => attrsIn(page)).toMatchObject({ src: "/tall.svg", width: 320, height: 400, alt: "Green hills under a low sun", align: "center" });
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => attrsIn(page)).toMatchObject({ src: "./hills.svg", width: 320, height: 180 });

  await picture(page).click();
  await options(page).click();
  await page.getByRole("menuitem", { name: "Remove image" }).click();
  await expect.poll(() => attrsIn(page)).toEqual({});
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => attrsIn(page)).toMatchObject({ src: "./hills.svg" });
});

test("a link to something that never loads keeps the width too", async ({ page }) => {
  await picture(page).click();
  await options(page).click();
  await page.getByRole("menuitem", { name: "Replace" }).click();
  await page.getByLabel("Paste an image link").fill("/gone.png");
  await page.keyboard.press("Enter");
  await expect.poll(() => attrsIn(page)).toMatchObject({ src: "/gone.png", width: 320 });
});

/** The demo's picture at a width, moved into a table of one cell. */
const inTable = (page: Page, width: number) =>
  page.evaluate((width) => {
    const editor = window.molatDemo.a;
    const { blocks } = editor.doc;
    const at = blocks.findIndex((block) => block.id === "photo");
    const photo = blocks[at]!;
    const cell = { id: "cell", type: "table_cell", children: [{ ...photo, attrs: { ...photo.attrs, width, height: Math.round((width * 9) / 16) } }] };
    const ops = [
      { type: "remove_block" as const, blockId: "photo" },
      { type: "insert_block" as const, parentId: null, index: at, block: { id: "grid", type: "table", children: [{ id: "row", type: "table_row", children: [cell] }] } },
    ];
    editor.apply({ ops, actor: editor.actor });
  }, width);
const widthInTable = (page: Page) =>
  page.evaluate(() => {
    const widthIn = (blocks: readonly Block[]): unknown => blocks.map((block) => (block.id === "photo" ? block.attrs?.width : widthIn(block.children ?? []))).flat(9).find((width) => width !== undefined);
    return widthIn(window.molatDemo.b.doc.blocks);
  });

test("in a table a picture grows again, and Alt+F10 opens its own options", async ({ page }) => {
  await inTable(page, 150);
  await picture(page).click();
  await expect(slider(page)).toBeVisible();
  const handle = (await slider(page).boundingBox())!;
  const [x, y] = [handle.x + handle.width / 2, handle.y + handle.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 25, y, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => widthInTable(page)).toBe(200);
  expect(await widthOf(page)).toBe(200);
  await page.keyboard.press("Alt+F10");
  await expect(page.getByRole("menuitem", { name: "Resize" })).toBeVisible();
});

test("the smallest picture can be made larger from the middle of its handle", async ({ page }) => {
  await arrowToPicture(page);
  await pick(page, "Resize");
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await expect.poll(() => attrsIn(page)).toMatchObject({ width: 48 });
  await picture(page).scrollIntoViewIfNeeded();
  // The handles follow a scroll in the next frame.
  await expect.poll(async () => Math.abs((await slider(page).boundingBox())!.y + 20 - (await picture(page).boundingBox())!.y - 13.5)).toBeLessThan(2);
  const handle = (await slider(page).boundingBox())!;
  const [x, y] = [handle.x + handle.width / 2, handle.y + handle.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 20, y, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => attrsIn(page)).toMatchObject({ width: 88 });
});

test("nothing is offered while read-only, and the caption stays text", async ({ page }) => {
  await picture(page).click();
  await expect(slider(page)).toBeVisible();
  await page.locator("#read-only-toggle").check();
  await expect(slider(page)).toBeHidden();
  await expect(options(page)).toBeHidden();
  await caption(page).click();
  await expect(page.getByRole("textbox", { name: "Caption" })).toHaveCount(0);
});

test("on a phone the picture and its handles stay in the column", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await picture(page).click();
  await expect(slider(page)).toBeVisible();
  const column = (await page.locator("#pane-a [data-block-id=start]").boundingBox())!;
  await pick(page, "Resize");
  await page.keyboard.press("End");
  const [box, handle] = [(await picture(page).boundingBox())!, (await slider(page).boundingBox())!];
  expect(Math.round(box.width)).toBe(Math.round(column.width));
  expect(handle.x + handle.width).toBeLessThanOrEqual(column.x + column.width + 1);
  await page.keyboard.press("Escape");
  expect(await attrsIn(page)).toMatchObject({ width: 320 });
});

test("Alt+F10 right after a picture is selected opens its menu, before the button is drawn", async ({ page }) => {
  // A busy page draws late: from here on, a frame takes half a second.
  await page.evaluate(() => {
    const frame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (run) => window.setTimeout(() => frame(run), 500);
  });
  await picture(page).click();
  await page.keyboard.press("Alt+F10");
  await expect(page.getByRole("menuitem", { name: "Edit caption" })).toBeVisible();
});
