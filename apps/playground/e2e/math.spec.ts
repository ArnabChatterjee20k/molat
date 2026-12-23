// Equations in the demo, in a real browser: put in and changed with the keyboard only, one undo step each, and the same for both people.
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

/** The blocks between the typing line and the demo's callout: text with equations as `<tex>`, and equations on their own as `[tex]`. */
const written = (page: Page, pane: "a" | "b" = "b"): Promise<string[]> =>
  page.evaluate((pane) => {
    const outline = (block: Block): string =>
      block.type === "math_block" ? `[${String(block.attrs?.tex)}]` : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : `<${String(inline.attrs?.tex)}>`)).join("");
    const blocks = window.molatDemo[pane].doc.blocks;
    const at = (id: string) => blocks.findIndex((block) => block.id === id);
    return blocks.slice(at("start") + 1, at("note")).map(outline);
  }, pane);

const field = (page: Page) => page.getByRole("textbox", { name: "Equation in TeX" });
/** The TeX of the demo's own two equations in Ben's editor. */
const demoTex = (page: Page): Promise<unknown[]> =>
  page.evaluate(() => {
    const blocks = window.molatDemo.b.doc.blocks;
    const inline = blocks.find(({ id }) => id === "equation-text")?.content?.find((part) => "type" in part && part.type === "math");
    return [blocks.find(({ id }) => id === "equation")?.attrs?.tex, inline && "attrs" in inline ? inline.attrs?.tex : undefined];
  });

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const end = { blockId: "start", offset: 20 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: end, head: end } });
  });
  await page.keyboard.press("Enter");
});

test("an equation in a line is written, changed and undone with the keyboard", async ({ page }) => {
  await page.keyboard.type("So /inline");
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("\\frac{a}{b}");
  await expect(page.locator(".molat-math-preview:visible mfrac")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeHidden();
  await page.keyboard.type(" holds");
  await expect.poll(() => written(page)).toEqual(["So <\\frac{a}{b}> holds"]);
  await expect(page.locator("#pane-b .molat-math mfrac").first()).toBeVisible();

  // Back to it with the arrows: the equation is selected, and Enter opens it.
  for (let i = 0; i < 7; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await expect(field(page)).toHaveValue("\\frac{a}{b}");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("x^2");
  await page.keyboard.press("Enter");
  await expect.poll(() => written(page)).toEqual(["So <x^2> holds"]);
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => written(page)).toEqual(["So <\\frac{a}{b}> holds"]);
});

test("Alt+F10 on a selected equation opens its field, not the formatting menu", async ({ page }) => {
  await page.keyboard.type("So /inline");
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("x^2");
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeHidden();
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("#pane-a .molat-math[data-selected], molat-bubble-menu:visible").first()).toBeVisible();
  await page.keyboard.press("Alt+F10");
  await expect(field(page)).toBeFocused();
  await expect(field(page)).toHaveValue("x^2");
});

test("an equation of its own goes in and out in one undo step, and typing goes on under it", async ({ page }) => {
  await page.keyboard.type("/equation");
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("a");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("+ b");
  await page.keyboard.press("Enter");
  await expect.poll(() => written(page)).toContain("[a\n+ b]");
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => written(page)).toEqual(["/equation"]);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(() => written(page)).toContain("[a\n+ b]");
  // Done again, it leaves the caret where it was: on the line under the equation.
  await page.keyboard.type("after");
  await expect.poll(() => written(page)).toEqual(["[a\n+ b]", "after"]);
});

test("equations work in a column: put in, reached with the arrows and changed", async ({ page }) => {
  const column = (pane: "a" | "b" = "b") =>
    page.evaluate((pane) => {
      const left = window.molatDemo[pane].doc.blocks.find(({ id }) => id === "sides")!.children![0]!;
      return left.children!.map((block) => (block.type === "math_block" ? `[${String(block.attrs!.tex)}]` : block.content!.map((inline) => ("text" in inline ? inline.text : `<${String(inline.attrs!.tex)}>`)).join("")));
    }, pane);
  const text = "Two columns keep things side by side.";
  await page.evaluate((offset) => {
    const editor = window.molatDemo.a;
    const end = { blockId: "side-left-text", offset };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: end, head: end } });
  }, text.length);
  await page.keyboard.press("Enter");
  await page.keyboard.type("/equation");
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("a^2");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await column()).slice(0, 2)).toEqual([text, "[a^2]"]);
  await page.keyboard.type("so /inline");
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("b");
  await page.keyboard.press("Enter");
  await expect.poll(() => column()).toEqual([text, "[a^2]", "so <b>"]);

  // Up goes to the equation in this column, not past it.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("a^2");
  await page.keyboard.type("+1");
  await page.keyboard.press("Enter");
  await expect.poll(() => column()).toEqual([text, "[a^2+1]", "so <b>"]);
  await expect(page.locator("#pane-b [data-block-id=side-left] math")).toHaveCount(2);
});

test("an equation in a toggle is passed over while closed, and drawn and reached once open", async ({ page }) => {
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const hidden = { id: "hidden", type: "math_block", attrs: { tex: "x^2" } };
    editor.apply({ ops: [{ type: "insert_block", parentId: "more", index: 1, block: hidden }], actor: editor.actor });
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
  });
  const toTitle = () =>
    page.evaluate(() => {
      const editor = window.molatDemo.a;
      const at = { blockId: "more-title", offset: 0 };
      editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: at, head: at } });
    });
  const selected = () => page.evaluate(() => { const { selection } = window.molatDemo.a; return selection.kind === "blocks" ? selection.blockIds : [selection.head.blockId]; });
  const equation = page.locator("#pane-a [data-block-id=hidden]");
  // Everyone finds it as they left it: closed by the key, if it was open.
  if (await equation.isVisible()) {
    await toTitle();
    await page.keyboard.press("ControlOrMeta+Enter");
  }
  await expect(equation).toBeHidden();
  await toTitle();
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowRight");
  await expect.poll(selected).toEqual(["photo"]);

  await toTitle();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(equation.locator("msup")).toBeVisible();
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowRight");
  await expect.poll(selected).toEqual(["hidden"]);
  await page.keyboard.press("Enter");
  await expect(field(page)).toHaveValue("x^2");
});

test("Escape leaves the text as it was", async ({ page }) => {
  await page.keyboard.type("a /inline");
  await page.keyboard.press("Enter");
  await expect(field(page)).toBeFocused();
  await page.keyboard.type("x");
  await page.keyboard.press("Escape");
  await expect(field(page)).toBeHidden();
  await page.keyboard.type("!");
  await expect.poll(() => written(page)).toEqual(["a /inline!"]);
});

test("a click opens an equation, a press outside keeps what was typed, and TeX it can't draw stays as text", async ({ page }) => {
  const block = page.locator("#pane-a [data-block-id=equation]");
  await block.click();
  await expect(field(page)).toBeFocused();
  await field(page).fill("\\nope{x}");
  await expect(page.locator(".molat-math-field-note:visible")).toContainText("\\nope");
  await page.locator("#pane-a [data-block-id=note-text]").click();
  await expect(field(page)).toBeHidden();
  await expect.poll(async () => (await demoTex(page))[0]).toBe("\\nope{x}");
  await expect(page.locator("#pane-b [data-block-id=equation] .molat-math-source")).toHaveText("\\nope{x}");

  await page.locator("#pane-a [data-block-id=equation-text] .molat-math").click();
  await expect(field(page)).toHaveValue("E = mc^2");
  await page.getByRole("button", { name: "Remove equation" }).click();
  await expect.poll(async () => (await demoTex(page))[1]).toBeUndefined();
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await demoTex(page))[1]).toBe("E = mc^2");
});

test("the popover fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("#pane-a [data-block-id=equation]").click();
  await expect(field(page)).toBeFocused();
  await expect
    .poll(async () => {
      const box = await page.locator(".molat-math-popover-content:visible").boundingBox();
      return box!.x >= 0 && box!.x + box!.width <= 390;
    })
    .toBe(true);
});

test("copied, an equation is its TeX in plain text and an equation where it is pasted", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: { blockId: "equation-text", offset: 48 }, head: { blockId: "equation-text", offset: 55 } } });
  });
  await page.keyboard.press("ControlOrMeta+c");
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("too: $E = mc^2$.");
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const blocks = editor.doc.blocks;
    const at = { blockId: blocks[blocks.findIndex(({ id }) => id === "start") + 1]!.id, offset: 0 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: at, head: at } });
  });
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(() => written(page)).toEqual(["too: <E = mc^2>."]);
});

test.describe("in the built page", () => {
  // The dev server gives every module of a package at once; only the build shows what loads when.
  const preview = `http://localhost:${process.env.MOLAT_E2E_PREVIEW_PORT ?? 5197}`;
  test.use({ serviceWorkers: "block" });

  test("what reads TeX loads when an equation comes near, with no TeX flashing up and hardly any movement", async ({ page, inputMode }) => {
    await page.setViewportSize({ width: 1280, height: 400 });
    const asked: string[] = [];
    let release = (): void => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    await page.route(/\/_app\/math-[^/]*\.js$/, async (route) => {
      asked.push(route.request().url());
      await released;
      await route.continue();
    });
    await page.goto(`${preview}/?input=${inputMode}`);
    await page.waitForFunction(() => !!window.molatDemo);
    const equation = page.locator("#pane-a [data-block-id=equation]");
    const after = page.locator("#pane-a [data-block-id=equation-text]");
    await expect(equation.locator(".molat-math-blank")).toHaveCSS("opacity", "0");
    await page.waitForLoadState("networkidle");
    expect(asked).toEqual([]);

    await equation.scrollIntoViewIfNeeded();
    await expect.poll(() => asked.length).toBeGreaterThan(0);
    expect(await equation.locator("math").count()).toBe(0);
    await expect(equation.locator(".molat-math-blank")).toHaveCSS("opacity", "0");
    const top = (await after.boundingBox())!.y;
    release();
    await expect(equation.locator("math")).toBeVisible();
    await expect(after.locator("math")).toBeVisible();
    expect(Math.abs((await after.boundingBox())!.y - top)).toBeLessThan(4);
  });

  test("the slash menu loads it for a new equation, wherever the demo's own are", async ({ page, inputMode }) => {
    await page.setViewportSize({ width: 1280, height: 400 });
    await page.goto(`${preview}/?input=${inputMode}`);
    await page.waitForFunction(() => !!window.molatDemo);
    await page.evaluate(() => {
      const editor = window.molatDemo.a;
      (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
      const end = { blockId: "start", offset: 20 };
      editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: end, head: end } });
    });
    await page.keyboard.press("Enter");
    await page.keyboard.type("/inline");
    await page.keyboard.press("Enter");
    await expect(field(page)).toBeFocused();
    await page.keyboard.type("x^2");
    await expect(page.locator(".molat-math-preview:visible msup")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect.poll(() => written(page)).toEqual(["<x^2>"]);
    await expect(page.locator("#pane-a .molat-math-blank")).toHaveCount(0);
  });
});
