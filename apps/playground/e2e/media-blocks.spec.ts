// Videos, sounds and files to download in the demo, in a real browser: put in by link and by upload, played, saved, and
// changed from their menu, with the same for both people.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import type { Block } from "@molat/engine";
import { expect, test } from "./fixtures.ts";

const sample = (name: string) => readFileSync(fileURLToPath(new URL(`../public/${name}`, import.meta.url)));
type Pane = "a" | "b";

/** The attrs of the blocks of one type in a person's document, without the demo's own. */
const added = (page: Page, type: string, pane: Pane = "b") =>
  page.evaluate(([type, pane]) => window.molatDemo[pane as Pane].doc.blocks.filter((block) => block.type === type && !["clip", "sound", "list"].includes(block.id)).map((block) => ({ ...block.attrs })), [type, pane] as const);
const attrsOf = (page: Page, id: string, pane: Pane = "b") => page.evaluate(([id, pane]) => ({ ...window.molatDemo[pane as Pane].doc.blocks.find((block) => block.id === id)?.attrs }), [id, pane] as const);
const selection = (page: Page) => page.evaluate(() => window.molatDemo.a.selection);
const pane = (page: Page) => page.locator("section.pane:has(#pane-a)");
const shown = (page: Page, id: string) => page.locator(`#pane-a [data-block-id=${id}]`);

/** Focuses Ana's pane with the caret in the empty line at its end, in view. */
async function caretAtEnd(page: Page) {
  await shown(page, "end").scrollIntoViewIfNeeded();
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const end = { blockId: "end", offset: 0 };
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: end, head: end } });
  });
}

/** Picks an entry of the selected block's menu with the keyboard. */
async function pick(page: Page, name: string) {
  await expect(pane(page).getByRole("button", { name: / options$/ })).toBeVisible();
  await page.keyboard.press("Alt+F10");
  await expect(page.getByRole("menuitem", { name: "Replace" })).toBeVisible();
  await page.keyboard.type(name.toLowerCase());
  await expect(page.locator(":focus")).toHaveText(new RegExp(`^${name}`));
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Replace" })).toBeHidden();
}

test.beforeEach(async ({ page, inputMode }) => {
  await page.goto(`/?media&input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

for (const [type, label, address] of [["video_player", "video", "/dusk.webm"], ["audio_player", "audio", "/chime.mp3"], ["file_download", "file", "/packing-list.txt"]] as const) {
  test(`a link to ${label === "audio" ? "a sound" : `a ${label}`} goes in with the keyboard alone, for both people, and one undo takes it back`, async ({ page }) => {
    await caretAtEnd(page);
    await page.keyboard.type(`/${label}`);
    await expect(page.getByRole("option", { name: new RegExp(`^${label}$`, "i") })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("textbox", { name: /^Paste a link to/ })).toBeFocused();
    await page.keyboard.type(address);
    await page.keyboard.press("Enter");
    await expect.poll(() => added(page, type)).toEqual([{ src: address }]);
    expect(await page.evaluate(() => JSON.stringify(window.molatDemo.b.doc))).not.toContain(`/${label}"`);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => added(page, type)).toEqual([]);
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect.poll(() => added(page, type)).toEqual([{ src: address }]);
  });
}

test("nothing plays until someone presses play, by pointer or from the menu", async ({ page }) => {
  await page.waitForFunction(() => [...document.querySelectorAll<HTMLMediaElement>("video, audio")].every((player) => player.readyState > 0));
  expect(await page.evaluate(() => [...document.querySelectorAll<HTMLMediaElement>("video, audio")].map((player) => [player.paused, player.autoplay, player.currentTime]))).toEqual(Array(4).fill([true, false, 0]));
  await shown(page, "list").locator(".molat-file-name").click();
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => selection(page)).toEqual({ kind: "blocks", blockIds: ["sound"] });
  await pick(page, "Play");
  const sound = shown(page, "sound").locator("audio");
  await expect.poll(() => sound.evaluate((player: HTMLAudioElement) => player.currentTime)).toBeGreaterThan(0);
  // Only on the page of who pressed it.
  expect(await page.locator("#pane-b audio").evaluate((player: HTMLAudioElement) => player.paused)).toBe(true);
});

test("a video's own controls work while editing: dragging along its timeline moves it", async ({ page }) => {
  const video = shown(page, "clip").locator("video");
  await video.scrollIntoViewIfNeeded();
  await expect.poll(() => video.evaluate((player: HTMLVideoElement) => player.readyState)).toBeGreaterThan(0);
  const box = (await video.boundingBox())!;
  const y = box.y + box.height - 22;
  await page.mouse.move(box.x + 60, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, y, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => video.evaluate((player: HTMLVideoElement) => player.currentTime)).toBeGreaterThan(1);
  // It has the focus now, so keys are its own and leave the document alone.
  const before = await page.evaluate(() => JSON.stringify(window.molatDemo.a.doc));
  await page.keyboard.press("Backspace");
  await page.keyboard.press("ArrowUp");
  expect(await page.evaluate(() => JSON.stringify(window.molatDemo.a.doc))).toBe(before);
  // A click on the picture plays it, and selects it with the keyboard back in the text: Backspace removes it, and undo brings it back.
  await video.click({ position: { x: 60, y: 60 } });
  await expect.poll(() => selection(page)).toEqual({ kind: "blocks", blockIds: ["clip"] });
  await expect(page.getByRole("textbox", { name: "Ana" })).toBeFocused();
  await page.keyboard.press("Backspace");
  await expect(video).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(shown(page, "clip").locator("video")).toHaveCount(1);
});

test("the arrow keys reach each one, and its menu captions, renames and removes it", async ({ page }) => {
  await caretAtEnd(page);
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => selection(page)).toEqual({ kind: "blocks", blockIds: ["list"] });
  await expect(pane(page).getByRole("button", { name: "File options" })).toBeVisible();
  await pick(page, "Add caption");
  await page.keyboard.type("For two people");
  await page.keyboard.press("Enter");
  await expect.poll(() => attrsOf(page, "list")).toMatchObject({ caption: "For two people" });
  await expect(page.locator("#pane-b [data-block-id=list] figcaption")).toHaveText("For two people");
  await pick(page, "Rename");
  await expect(page.getByRole("textbox", { name: "File name" })).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("What to bring.txt");
  await page.keyboard.press("Enter");
  await expect(page.locator("#pane-b .molat-file-name")).toHaveText("What to bring.txt");
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => selection(page)).toEqual({ kind: "blocks", blockIds: ["sound"] });
  await pick(page, "Remove");
  await expect.poll(() => attrsOf(page, "sound")).toEqual({});
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(() => attrsOf(page, "sound")).toEqual({ src: "./chime.mp3", name: "Chime" });
});

test("a new file name typed before its field has loaded goes on in the field, never in the document", async ({ page, inputMode }) => {
  let load!: () => void;
  const loads = new Promise<void>((resolve) => (load = resolve));
  await page.route(/image-tools/, async (route) => {
    await loads;
    await route.continue();
  });
  await page.goto(`/?media&input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  const count = () => page.evaluate(() => window.molatDemo.a.doc.blocks.length);
  const before = await count();
  await caretAtEnd(page);
  await page.keyboard.press("ArrowLeft");
  await pick(page, "Rename");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("What to");
  load();
  await expect(page.locator(".molat-image-alt input")).toBeFocused();
  await page.keyboard.type(" bring.txt");
  await page.keyboard.press("Enter");
  await expect(page.locator("#pane-b .molat-file-name")).toHaveText("What to bring.txt");
  expect(await count()).toBe(before);
});

test("a file is saved under its name from its arrow and from its menu; a click elsewhere on it only selects it", async ({ page }) => {
  await shown(page, "list").locator(".molat-file-name").click();
  await expect.poll(() => selection(page)).toEqual({ kind: "blocks", blockIds: ["list"] });
  const [fromArrow] = await Promise.all([page.waitForEvent("download"), shown(page, "list").locator(".molat-file-download").click()]);
  expect(fromArrow.suggestedFilename()).toBe("Packing list.txt");
  const [fromMenu] = await Promise.all([page.waitForEvent("download"), pick(page, "Download")]);
  expect(fromMenu.suggestedFilename()).toBe("Packing list.txt");
  expect(new URL(page.url()).pathname).toBe("/");
  // Someone who only reads clicks anywhere on it.
  await page.getByRole("checkbox", { name: "Read-only" }).check();
  const [whileReading] = await Promise.all([page.waitForEvent("download"), shown(page, "list").locator(".molat-file-name").click()]);
  expect(whileReading.suggestedFilename()).toBe("Packing list.txt");
});

test("one of several in a row stays selected at any key", async ({ page }) => {
  await shown(page, "sound").evaluate((figure) => figure.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
  for (const key of ["Shift", "Control", "F8"]) await page.keyboard.press(key);
  expect(await selection(page)).toEqual({ kind: "blocks", blockIds: ["sound"] });
  for (const id of ["clip", "photo"]) {
    await page.keyboard.press("ArrowUp");
    await expect.poll(() => selection(page)).toEqual({ kind: "blocks", blockIds: [id] });
  }
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => selection(page)).toEqual({ kind: "blocks", blockIds: ["clip"] });
  const order = () => page.evaluate(() => window.molatDemo.b.doc.blocks.map((block) => block.id));
  const before = await order();
  // What deletes or types acts on it, not on the start of the document.
  await page.keyboard.press("Delete");
  await expect.poll(order).toEqual(before.filter((id) => id !== "clip"));
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(order).toEqual(before);
  await expect(page.locator("#pane-a [data-block-id=title]")).toHaveText("Welcome to Molat");
});

test("one that can't be played says so", async ({ page }) => {
  await page.evaluate(() => window.molatDemo.b.run("setBlockAttrs", { blockId: "clip", attrs: { src: "/packing-list.txt" } }));
  await expect(shown(page, "clip")).toHaveAttribute("data-unplayable", "");
  await page.evaluate(() => window.molatDemo.b.run("setBlockAttrs", { blockId: "clip", attrs: { src: "/dusk.webm" } }));
  await expect(shown(page, "clip")).not.toHaveAttribute("data-unplayable", "");
});

test("a video and a file are uploaded and go in with their names, and another one takes a file's place", async ({ page, inputMode }) => {
  const uploads: string[] = [];
  await page.route((url) => url.pathname.startsWith("/assets/"), async (route) => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    if (request.method() !== "POST") return route.fulfill({ status: 200, contentType: "video/webm", body: sample("dusk.webm") });
    uploads.push(search);
    await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ url: `${pathname}/${uploads.length}` }) });
  });
  await page.goto("about:blank");
  await page.goto(`/?media&input=${inputMode}#token=t`);
  await page.waitForFunction(() => !!window.molatDemo);
  // Listening from here on: Playwright needs a moment to catch file choosers, and one opened before that is cancelled.
  page.on("filechooser", () => {});
  const choose = async (button: string, file: { name: string; mimeType: string; buffer: Buffer }) => {
    await expect(page.getByRole("button", { name: button })).toBeVisible();
    const chooser = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: button }).click();
    await (await chooser).setFiles(file);
  };
  await caretAtEnd(page);
  await page.keyboard.type("/video");
  await page.keyboard.press("Enter");
  await choose("Upload a video", { name: "Dusk.webm", mimeType: "video/webm", buffer: sample("dusk.webm") });
  await expect.poll(() => added(page, "video_player")).toEqual([{ src: expect.stringMatching(/\/assets\/playground-welcome\/1$/), name: "Dusk.webm" }]);
  await expect.poll(() => page.locator("#pane-b video").last().evaluate((player: HTMLVideoElement) => player.videoWidth)).toBe(640);
  await shown(page, "list").locator(".molat-file-name").click();
  await pick(page, "Replace");
  await choose("Upload a file", { name: "Plan.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(2500) });
  await expect.poll(() => attrsOf(page, "list")).toEqual({ src: expect.stringMatching(/\/2\?name=Plan\.pdf$/), name: "Plan.pdf", size: 2500 });
  await expect(page.locator("#pane-b .molat-file")).toHaveText(/Plan\.pdf 2\.5 KB/);
  expect(uploads).toEqual(["?kind=video", "?kind=file"]);
});

test("fits a phone, with long names on more lines", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.evaluate(() => window.molatDemo.b.run("setBlockAttrs", { blockId: "list", attrs: { name: `${"a-long-name-".repeat(12)}.pdf` } }));
  await expect(page.locator("#pane-b .molat-file-name")).toContainText("a-long-name");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const box = (await shown(page, "list").locator(".molat-file").boundingBox())!;
  const name = (await shown(page, "list").locator(".molat-file-name").boundingBox())!;
  expect(name.x + name.width).toBeLessThan(box.x + box.width);
});

test("in a table cell each opens its own options with Alt+F10", async ({ page }) => {
  for (const id of ["clip", "sound", "list"]) {
    await page.evaluate((id) => {
      const editor = window.molatDemo.a;
      const { blocks } = editor.doc;
      const index = blocks.findIndex((block) => block.id === id);
      const cell = { id: `${id}-cell`, type: "table_cell", children: [blocks[index]!] };
      const table = { id: `${id}-table`, type: "table", children: [{ id: `${id}-row`, type: "table_row", children: [cell] }] };
      editor.apply({ ops: [{ type: "remove_block", blockId: id }, { type: "insert_block", parentId: null, index, block: table }], actor: editor.actor });
      (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
      editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "blocks", blockIds: [id] } });
    }, id);
    await shown(page, id).scrollIntoViewIfNeeded();
    await expect(pane(page).getByRole("button", { name: / options$/ }).last()).toBeVisible();
    await page.keyboard.press("Alt+F10");
    await expect(page.getByRole("menuitem", { name: "Replace" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem", { name: "Replace" })).toBeHidden();
  }
});

test("a file's button is inside its line, not in the margin", async ({ page }) => {
  await shown(page, "list").locator(".molat-file-name").click();
  const button = pane(page).getByRole("button", { name: "File options" });
  await expect(button).toBeVisible();
  const line = (await shown(page, "list").locator(".molat-file").boundingBox())!;
  const box = (await button.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(line.x + line.width);
  expect(Math.abs(box.y + box.height / 2 - line.y - line.height / 2)).toBeLessThan(2);
});

/** Selects one block with the focus in Ana's text. */
const select = (page: Page, id: string) =>
  page.evaluate((id) => {
    const editor = window.molatDemo.a;
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "blocks", blockIds: [id] } });
  }, id);

test("each in a row can be copied and pasted, and cut", async ({ page }) => {
  const copies = (type: string) => page.evaluate((type) => {
    // A block can also be inside another one.
    const inside = (blocks: readonly Block[]): Block[] => blocks.flatMap((block) => [block, ...inside(block.children ?? [])]);
    return inside(window.molatDemo.b.doc.blocks).filter((block) => block.type === type).map((block) => ({ ...block.attrs }));
  }, type);
  for (const [id, type] of [["photo", "image"], ["clip", "video_player"], ["sound", "audio_player"], ["list", "file_download"]] as const) {
    const [original] = await copies(type);
    await select(page, id);
    await page.keyboard.press("ControlOrMeta+c");
    await caretAtEnd(page);
    await page.keyboard.press("ControlOrMeta+v");
    await expect.poll(async () => (await copies(type)).length, id).toBe(2);
    const [, copy] = await copies(type);
    expect({ ...copy, src: new URL(String(copy!.src), page.url()).pathname }).toEqual({ ...original, src: new URL(String(original!.src), page.url()).pathname });
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await copies(type)).length, id).toBe(1);
    await select(page, id);
    await page.keyboard.press("ControlOrMeta+x");
    await expect.poll(async () => (await copies(type)).length, id).toBe(0);
    // The cut leaves the caret in the code above, where a paste is only text.
    await caretAtEnd(page);
    await page.keyboard.press("ControlOrMeta+v");
    await expect.poll(async () => (await copies(type)).length, id).toBe(1);
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => page.evaluate((id) => window.molatDemo.b.doc.blocks.some((block) => block.id === id), id)).toBe(true);
  }
});

test("Shift+Delete cuts: what it takes out can be pasted", async ({ page }) => {
  const has = (id: string) => page.evaluate((id) => window.molatDemo.b.doc.blocks.some((block) => block.id === id), id);
  const count = (type: string) => page.evaluate((type) => {
    const inside = (blocks: readonly Block[]): Block[] => blocks.flatMap((block) => [block, ...inside(block.children ?? [])]);
    return inside(window.molatDemo.b.doc.blocks).filter((block) => block.type === type).length;
  }, type);
  for (const [id, type] of [["photo", "image"], ["clip", "video_player"], ["sound", "audio_player"], ["list", "file_download"]] as const) {
    await select(page, id);
    await page.keyboard.press("Shift+Delete");
    await expect.poll(() => has(id), id).toBe(false);
    await caretAtEnd(page);
    await page.keyboard.press("ControlOrMeta+v");
    await expect.poll(() => count(type), id).toBe(1);
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => has(id), id).toBe(true);
  }
  // Text too.
  const text = (id: string) => page.evaluate((id) => (window.molatDemo.b.doc.blocks.find((block) => block.id === id)?.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""), id);
  await caretAtEnd(page);
  await page.keyboard.type("one two");
  await page.keyboard.press("ControlOrMeta+Shift+ArrowLeft");
  await page.keyboard.press("Shift+Delete");
  await expect.poll(() => text("end")).toBe("one ");
  await page.keyboard.press("ControlOrMeta+v");
  await page.keyboard.press("ControlOrMeta+v");
  await expect.poll(() => text("end")).toBe("one twotwo");
});

for (const key of ["Backspace", "Delete"]) {
  test(`${key} takes out each in a row, and the caret never goes to the start of the document`, async ({ page }) => {
    const has = (id: string) => page.evaluate((id) => window.molatDemo.b.doc.blocks.some((block) => block.id === id), id);
    for (let round = 0; round < 4; round++) {
      for (const id of ["photo", "clip", "sound", "list"]) {
        await select(page, id);
        await page.keyboard.press(key);
        await expect.poll(() => has(id), id).toBe(false);
        // Chrome may move the caret some time after the key.
        await page.waitForTimeout(60);
        expect(JSON.stringify(await selection(page)), `${id}, round ${round}`).not.toContain('"title"');
        await page.keyboard.press("ControlOrMeta+z");
        await expect.poll(() => has(id), id).toBe(true);
      }
    }
  });
}

test("a selected block is copied and cut also when Chrome tells the page instead of the text", async ({ page }) => {
  const send = (type: "copy" | "cut", isFocused = true) =>
    page.evaluate(([type, isFocused]) => {
      if (!isFocused) (document.activeElement as HTMLElement).blur();
      const event = new ClipboardEvent(type, { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
      document.body.dispatchEvent(event);
      return [event.defaultPrevented, event.clipboardData!.getData("text/html").includes("<video"), window.molatDemo.a.doc.blocks.some((block) => block.id === "clip")];
    }, [type, isFocused] as const);
  await select(page, "clip");
  expect(await send("copy")).toEqual([true, true, true]);
  expect(await send("copy", false)).toEqual([false, false, true]);
  await select(page, "clip");
  expect(await send("cut")).toEqual([true, true, false]);
  await caretAtEnd(page);
  expect(await send("copy")).toEqual([false, false, false]);
});
