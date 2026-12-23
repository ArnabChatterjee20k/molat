// The options of an image in the demo, in a real browser: size, place, caption, alt text, another picture, and the same for both people.
import type { Page } from "@playwright/test";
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

/** Puts the caret at the end of the text before the picture and arrows on to it. */
async function arrowToPicture(page: Page) {
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const start = { blockId: "start", offset: "Start writing here: ".length };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: start, head: start } });
  });
  await page.keyboard.press("ArrowRight");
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
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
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

test("Ben's change to the picture stays while Ana types its caption", async ({ page }) => {
  await caption(page).click();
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
  await page.route("**/tall.svg", (route) => route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="500"/>` }));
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
