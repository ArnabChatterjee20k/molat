import { readPdf } from "../../../packages/pdf/test/read-pdf.ts";
import { readFileSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { strFromU8, unzipSync } from "fflate";
import { expect, test } from "./fixtures.ts";

type PaneId = "a" | "b";

/** One pane of the demo: its editor, its own toolbar, and its blocks by id. */
function pane(page: Page, id: PaneId) {
  return {
    toolbar: page.locator(`section.pane:has(#pane-${id}) molat-toolbar`),
    block: (blockId: string): Locator => page.locator(`#pane-${id} [data-block-id="${blockId}"]`),
    /** Focuses the pane and selects a block's text from `from` to its end (a caret at the end by default), through its editor. */
    select: (blockId: string, from?: number) =>
      page.evaluate(
        ([id, blockId, from]) => {
          const editor = window.molatDemo[id];
          const find = (blocks: typeof editor.doc.blocks): (typeof blocks)[number] | undefined => {
            for (const block of blocks) {
              const found = block.id === blockId ? block : find(block.children ?? []);
              if (found) return found;
            }
            return undefined;
          };
          const end = (find(editor.doc.blocks)?.content ?? []).reduce((length, inline) => length + ("text" in inline ? inline.text.length : 1), 0);
          // The pane's own editor is headless: its <molat-editor> focuses the text box.
          (document.getElementById(`pane-${id}`) as HTMLElement & { view: { focus(): void } }).view.focus();
          editor.apply({
            ops: [],
            actor: editor.actor,
            addToHistory: false,
            selectionAfter: { kind: "text", anchor: { blockId, offset: from ?? end }, head: { blockId, offset: end } },
          });
        },
        [id, blockId, from] as const,
      ),
  };
}

test.beforeEach(async ({ page, inputMode: mode }) => {
  await page.goto(`/?input=${mode}`);
  await page.waitForFunction(() => !!window.molatDemo);
});

test("loads two editors on the real engine, each with a toolbar, a bubble menu and a slash menu", async ({ page }) => {
  for (const id of ["a", "b"] as const) {
    const { toolbar, block } = pane(page, id);
    await expect(page.locator(`#pane-${id} .molat-editor-surface`)).toBeVisible();
    await expect(toolbar.getByRole("button", { name: "Bold" })).toBeVisible();
    await expect(block("title")).toHaveText("Welcome to Molat");
  }
  // The engine's own editor, one per pane, each with its own actor.
  expect(await page.evaluate(() => [window.molatDemo.a.actor.id, window.molatDemo.b.actor.id, "state" in window.molatDemo.a])).toEqual(["ana", "ben", true]);

  const a = pane(page, "a");
  await a.select("title", 0);
  await expect(page.getByRole("toolbar", { name: "Text formatting" })).toBeVisible();

  await a.select("start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  await expect(page.getByRole("option", { name: "Heading 2" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("option", { name: "Heading 2" })).toBeHidden();
});

test("typing in one pane shows up in the other", async ({ page }) => {
  await pane(page, "a").select("start");
  await page.keyboard.type("hello from Ana");
  await expect(pane(page, "b").block("start")).toHaveText("Start writing here: hello from Ana");

  await pane(page, "b").select("title");
  await page.keyboard.type("!");
  await expect(pane(page, "a").block("title")).toHaveText("Welcome to Molat!");
});

test("bold from the toolbar in one pane shows up in the other", async ({ page }) => {
  const a = pane(page, "a");
  await a.select("title", 0);
  await a.toolbar.getByRole("button", { name: "Bold" }).click();
  await expect(a.block("title").locator("strong")).toHaveText("Welcome to Molat");
  await expect(pane(page, "b").block("title").locator("strong")).toHaveText("Welcome to Molat");
});

test("Quote from the toolbar in one pane shows up in the other, and toggles off", async ({ page }) => {
  const a = pane(page, "a");
  await a.select("start");
  const quote = a.toolbar.getByRole("button", { name: "Quote" });
  await quote.click();
  await expect(quote).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('#pane-a blockquote [data-block-id="start"]')).toHaveCount(1);
  await expect(page.locator('#pane-b blockquote [data-block-id="start"]')).toHaveCount(1);
  await quote.click();
  await expect(quote).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#pane-b blockquote")).toHaveCount(0);
});

test("a block chosen from the slash menu in one pane shows up in the other", async ({ page }) => {
  await expect(page.locator("#pane-b h2")).toHaveCount(0);
  await pane(page, "a").select("start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/h2");
  await expect(page.getByRole("option", { name: "Heading 2" })).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.type("Notes");
  await expect(page.locator("#pane-a h2")).toHaveText("Notes");
  await expect(page.locator("#pane-b h2")).toHaveText("Notes");
  // The query typed after "/" is gone from both panes.
  await expect(page.locator("#pane-b")).not.toContainText("/h2");
});

test("the slash menu starts with its first block, and says so when nothing matches", async ({ page }) => {
  await pane(page, "a").select("start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/");
  const menu = page.locator(".molat-slash-menu-content:visible");
  const first = menu.getByRole("option").first();
  await expect(first).toBeVisible();
  // The menu's own 4px padding and 1px border, and nothing else above the first item.
  expect((await first.boundingBox())!.y - (await menu.boundingBox())!.y).toBeLessThanOrEqual(6);
  await page.keyboard.type("zzz");
  await expect(menu.getByText("No matching blocks")).toBeVisible();
});

test("an image link typed in the slash menu's Image field is inserted, and an unsafe one is refused", async ({ page }) => {
  await pane(page, "a").select("start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/img");
  await expect(page.getByRole("option", { name: "Image" })).toBeVisible();
  await page.keyboard.press("Enter");
  const field = page.getByLabel("Paste an image link");
  await expect(field).toBeVisible();
  await field.fill("javascript:alert(1)");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: "image link" })).toBeVisible();
  await expect(page.locator("#pane-a figure:not([data-block-id=photo]) img")).toHaveCount(0);
  await field.fill("example.com/cat.png");
  await page.keyboard.press("Enter");
  await expect(page.locator("#pane-a figure:not([data-block-id=photo]) img")).toHaveAttribute("src", "https://example.com/cat.png");
  await expect(page.locator("#pane-b figure:not([data-block-id=photo]) img")).toHaveAttribute("src", "https://example.com/cat.png");
});

test("clicking a slash entry that asks for a value opens its field, focused, and keeps it open", async ({ page }) => {
  await pane(page, "a").select("start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/img");
  const option = page.getByRole("option", { name: "Image" });
  await expect(option).toBeVisible();
  // The press that chooses the entry must not read as an outside press that closes the field at once.
  await option.click();
  const field = page.getByLabel("Paste an image link");
  await expect(field).toBeVisible();
  await expect(field).toBeFocused();
  await page.waitForTimeout(500);
  await expect(field).toBeVisible();
  await expect(field).toBeFocused();
  await field.fill("example.com/dog.png");
  await page.keyboard.press("Enter");
  await expect(page.locator("#pane-a figure:not([data-block-id=photo]) img")).toHaveAttribute("src", "https://example.com/dog.png");
});

test("undo in a pane takes back only that pane's edits", async ({ page }) => {
  const a = pane(page, "a");
  const b = pane(page, "b");
  await a.select("start");
  await page.keyboard.type("A");
  await b.select("title");
  await page.keyboard.type("B");
  await expect(a.block("title")).toHaveText("Welcome to MolatB");

  await a.select("start");
  await page.keyboard.press("ControlOrMeta+z");
  for (const { block } of [a, b]) {
    await expect(block("start")).toHaveText("Start writing here: ");
    await expect(block("title")).toHaveText("Welcome to MolatB");
  }

  await b.select("title");
  await page.keyboard.press("ControlOrMeta+z");
  for (const { block } of [a, b]) await expect(block("title")).toHaveText("Welcome to Molat");
  // Ben's undo had nothing of Ana's to take back, and Ana's undone text stays undone.
  await expect(a.block("start")).toHaveText("Start writing here: ");
});

/** Puts the caret `offset` characters into the link in pane A's intro paragraph, with the text focused. */
async function caretInLink(page: Page, offset: number): Promise<void> {
  await page.evaluate((offset) => {
    const editor = window.molatDemo.a;
    const intro = editor.doc.blocks.find((block) => block.id === "intro")!;
    let start = 0;
    for (const inline of intro.content ?? []) {
      if ("text" in inline && inline.marks?.some((mark) => mark.type === "link")) break;
      start += "text" in inline ? inline.text.length : 1;
    }
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    const point = { blockId: "intro", offset: start + offset };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: point, head: point } });
  }, offset);
}

const focusIsIn = (page: Page, selector: string) => page.evaluate((selector) => !!document.activeElement?.closest(selector), selector);

test("Alt+F10 moves focus into the bubble menu, arrows move between buttons, Escape returns with the selection intact", async ({ page }) => {
  await pane(page, "a").select("title", 0);
  await expect(page.getByRole("toolbar", { name: "Text formatting" })).toBeVisible();
  const selection = await page.evaluate(() => window.molatDemo.a.selection);

  await page.keyboard.press("Alt+F10");
  await expect.poll(() => focusIsIn(page, ".molat-bubble-menu-content")).toBe(true);
  const first = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
  await page.keyboard.press("ArrowRight");
  const second = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
  expect(second).not.toBe(first);
  expect(await focusIsIn(page, ".molat-bubble-menu-content")).toBe(true);

  await page.keyboard.press("Escape");
  await expect.poll(() => focusIsIn(page, "#pane-a .molat-editor-surface")).toBe(true);
  expect(await page.evaluate(() => window.molatDemo.a.selection)).toEqual(selection);
});

test("a button pressed from the bubble menu with the keyboard keeps the selection", async ({ page }) => {
  await pane(page, "a").select("title", 0);
  await expect(page.getByRole("toolbar", { name: "Text formatting" })).toBeVisible();
  const selection = await page.evaluate(() => window.molatDemo.a.selection);
  await page.keyboard.press("Alt+F10");
  await expect.poll(() => focusIsIn(page, ".molat-bubble-menu-content")).toBe(true);
  await page.keyboard.press("Space");
  await expect(pane(page, "a").block("title").locator("strong, b")).toHaveText("Welcome to Molat");
  expect(await page.evaluate(() => window.molatDemo.a.selection)).toEqual(selection);
});

test("the link preview opens when the caret enters a link without taking focus, and hides when it leaves", async ({ page }) => {
  const preview = page.locator('.molat-link-popover-content[data-mode="preview"]');
  await caretInLink(page, 2);
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("https://example.com");
  expect(await focusIsIn(page, "#pane-a .molat-editor-surface")).toBe(true);

  await pane(page, "a").select("title", 0);
  await page.keyboard.press("ArrowLeft");
  await expect(preview).toBeHidden();
});

test("Alt+F10 reaches the link preview, Escape closes it back to the text, and Remove unlinks", async ({ page }) => {
  const preview = page.locator('.molat-link-popover-content[data-mode="preview"]');
  await caretInLink(page, 2);
  await expect(preview).toBeVisible();

  await page.keyboard.press("Alt+F10");
  await expect.poll(() => focusIsIn(page, ".molat-link-popover-content")).toBe(true);
  await page.keyboard.press("Escape");
  await expect(preview).toBeHidden();
  expect(await focusIsIn(page, "#pane-a .molat-editor-surface")).toBe(true);

  await caretInLink(page, 3);
  await expect(preview).toBeVisible();
  await preview.getByRole("button", { name: "Remove link" }).click();
  await expect(pane(page, "a").block("intro").locator("a")).toHaveCount(0);
  await expect(preview).toBeHidden();
});

test("Mod+K with the caret in a link focuses the address field, and Escape returns to the text", async ({ page }) => {
  await caretInLink(page, 2);
  await expect(page.locator('.molat-link-popover-content[data-mode="preview"]')).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await expect(page.getByRole("textbox", { name: "Link address" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect.poll(() => focusIsIn(page, "#pane-a .molat-editor-surface")).toBe(true);
});

/** Records why the link popover `selector` closes from here on; the returned function reads the reasons so far. */
async function recordCloses(page: Page, selector: string): Promise<() => Promise<string[]>> {
  const closes = await page.evaluateHandle((selector) => {
    const closes: string[] = [];
    document.querySelector(`${selector} ui-popover`)!.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      if (!value && !event.defaultPrevented) closes.push(String(reason));
    });
    return closes;
  }, selector);
  return () => closes.jsonValue();
}

test("clicking inside the link again keeps the preview open", async ({ page }) => {
  const preview = page.locator('.molat-link-popover-content[data-mode="preview"]');
  const link = pane(page, "a").block("intro").locator("a");
  await link.click({ position: { x: 4, y: 6 } });
  await expect(preview).toBeVisible();
  const closes = await recordCloses(page, "#pane-a-links");
  await link.click({ position: { x: 14, y: 6 } });
  await link.click({ position: { x: 14, y: 6 } });
  await page.waitForTimeout(400);
  expect(await closes()).toEqual([]);
  await expect(preview).toBeVisible();
});

test("clicking twice in a link keeps the preview open in an editor put into a dialog that was already open", async ({ page, inputMode: mode }) => {
  // A page with every element: the demo has no dialog.
  await page.goto("/suggestions.html");
  await page.evaluate(async (input) => {
    const dialog = document.createElement("ui-dialog") as HTMLElement & { open: boolean };
    dialog.innerHTML = `<ui-dialog-content aria-label="Notes" style="width: 480px; height: 320px"></ui-dialog-content>`;
    document.body.append(dialog);
    dialog.open = true;
    await new Promise((resolve) => setTimeout(resolve, 100));
    const editor = document.createElement("molat-editor");
    editor.id = "notes";
    editor.viewOptions = { actor: { kind: "user", id: "ana" }, input };
    editor.doc = { blocks: [{ id: "n1", type: "paragraph", content: [{ text: "Read " }, { text: "the whole guide", marks: [{ type: "link", attrs: { href: "https://example.com/guide" } }] }] }] };
    const links = document.createElement("molat-link-popover");
    links.id = "notes-links";
    dialog.querySelector("ui-dialog-content")!.append(editor, links);
    links.controller = editor.controller;
  }, mode);
  const link = page.locator("#notes a");
  const preview = page.getByRole("dialog", { name: "Link preview" });
  await link.click({ position: { x: 4, y: 6 } });
  await expect(preview).toBeVisible();
  const closes = await recordCloses(page, "#notes-links");
  await link.click({ position: { x: 30, y: 6 } });
  await link.click({ position: { x: 30, y: 6 } });
  await page.waitForTimeout(400);
  expect(await closes()).toEqual([]);
  await expect(preview).toBeVisible();
  // A press in the dialog but outside the text still closes the preview, and only that.
  await page.mouse.click(...(await cornerOf(page.getByRole("dialog", { name: "Notes" }))));
  await expect(preview).toBeHidden();
  expect(await closes()).toEqual(["outside-press"]);
  await expect(page.getByRole("dialog", { name: "Notes" })).toBeVisible();
});

/** A point just inside the bottom right corner of an element. */
async function cornerOf(element: Locator): Promise<[number, number]> {
  const box = (await element.boundingBox())!;
  return [box.x + box.width - 6, box.y + box.height - 6];
}

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true });

  test("tapping twice in a link keeps the preview open, and a tap outside the text closes it", async ({ page }) => {
    // Chrome sometimes runs timers set at pointerup before it sends the tap's click, and sometimes after.
    // Holding the click back for a moment makes it always the first.
    await page.addInitScript(() => {
      window.addEventListener("click", (event) => {
        if (!event.isTrusted) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const { clientX, clientY, detail, target } = event;
        setTimeout(() => target!.dispatchEvent(new PointerEvent("click", { bubbles: true, cancelable: true, composed: true, clientX, clientY, detail, pointerType: "touch" })), 20);
      }, true);
    });
    await page.reload();
    await page.waitForFunction(() => !!window.molatDemo);
    const preview = page.locator('.molat-link-popover-content[data-mode="preview"]');
    const link = pane(page, "a").block("intro").locator("a");
    await link.tap({ position: { x: 4, y: 6 } });
    await expect(preview).toBeVisible();
    const closes = await recordCloses(page, "#pane-a-links");
    // Far enough apart that no two taps are a double tap, which selects the word.
    for (const x of [14, 24]) {
      await page.waitForTimeout(700);
      await link.tap({ position: { x, y: 6 } });
    }
    await page.waitForTimeout(400);
    expect(await closes()).toEqual([]);
    await expect(preview).toBeVisible();
    await page.locator("#pane-a-title").tap();
    await expect(preview).toBeHidden();
  });
});

test("a link address with a name before its host is refused with what to take out, and an email address becomes a link", async ({ page }) => {
  await pane(page, "a").select("title", 0);
  await page.keyboard.press("ControlOrMeta+k");
  const field = page.getByRole("textbox", { name: "Link address" });
  await expect(field).toBeFocused();
  const links = pane(page, "a").block("title").locator("a");
  for (const address of ["//example.com@other.example/a", "https://ada:secret@example.com"]) {
    await field.fill("");
    await page.keyboard.type(address);
    await page.keyboard.press("Enter");
    await expect(field).toHaveAccessibleDescription(/Remove the part before the @/);
    await expect(links).toHaveCount(0);
  }
  await field.fill("");
  await page.keyboard.type("ada@example.com");
  await page.keyboard.press("Enter");
  await expect(links).toHaveAttribute("href", "mailto:ada@example.com");
});

test("at phone width, a refused address's message wraps inside the popover and keeps it off the screen's edge", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const edges = (selector: string) =>
    page.locator(selector).filter({ visible: true }).evaluate((popup) => {
      const { left, right } = popup.getBoundingClientRect();
      return { left, rightGap: document.documentElement.clientWidth - right };
    });
  await caretInLink(page, 2);
  await page.keyboard.press("ControlOrMeta+k");
  const field = page.getByRole("textbox", { name: "Link address" });
  await expect(field).toBeFocused();
  await field.fill("//example.com@other.example/a");
  await page.keyboard.press("Enter");
  await expect(field).toHaveAccessibleDescription(/Remove the part before the @/);
  const link = await edges(".molat-link-popover-content");
  expect(Math.min(link.left, link.rightGap)).toBeGreaterThanOrEqual(7);
  await page.keyboard.press("Escape");

  await pane(page, "a").select("start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/img");
  await expect(page.getByRole("option", { name: "Image" })).toBeVisible();
  await page.keyboard.press("Enter");
  const image = page.getByLabel("Paste an image link");
  await expect(image).toBeFocused();
  await image.fill("//example.com@other.example/x.png");
  await page.keyboard.press("Enter");
  await expect(image).toHaveAccessibleDescription(/Remove the part before the @/);
  const prompt = await edges(".molat-slash-prompt-content");
  expect(Math.min(prompt.left, prompt.rightGap)).toBeGreaterThanOrEqual(7);
});

test("an image address with a name before its host is refused with what to take out", async ({ page }) => {
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await pane(page, "a").select("start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/img");
  await expect(page.getByRole("option", { name: "Image" })).toBeVisible();
  await page.keyboard.press("Enter");
  const field = page.getByLabel("Paste an image link");
  await expect(field).toBeFocused();
  await page.keyboard.type("//example.com@other.example/x.png");
  await page.keyboard.press("Enter");
  await expect(field).toHaveAccessibleDescription(/Remove the part before the @/);
  await expect(page.locator("#pane-a figure:not([data-block-id=photo]) img")).toHaveCount(0);
  expect(requests.filter((url) => url.includes("other.example"))).toEqual([]);
  await field.fill("");
  await page.keyboard.type("//example.com/x.png");
  await page.keyboard.press("Enter");
  await expect(page.locator("#pane-a figure:not([data-block-id=photo]) img")).toHaveAttribute("src", "https://example.com/x.png");
});

test("Go offline holds both sides' edits back, and they merge when Ana is back online", async ({ page }) => {
  const a = pane(page, "a");
  const b = pane(page, "b");
  const badge = page.locator("#sync-status");
  const waiting = page.locator("#waiting-changes");
  await expect(badge).toContainText("Synced");
  await expect(waiting).toBeHidden();

  await page.getByRole("button", { name: "Go offline" }).click();
  await expect(badge).toContainText("Offline");
  await expect(waiting).toHaveText("0 changes waiting");
  await a.select("start");
  await page.keyboard.type("Ana");
  await expect(waiting).toHaveText("3 changes waiting");
  await b.select("title");
  await page.keyboard.type(" (Ben)");
  await expect(a.block("start")).toHaveText("Start writing here: Ana");
  await expect(b.block("title")).toHaveText("Welcome to Molat (Ben)");
  // Each has its own edit and not the other's. Ben's edits aren't Ana's to send.
  await expect(b.block("start")).toHaveText("Start writing here:");
  await expect(a.block("title")).toHaveText("Welcome to Molat");
  await expect(waiting).toHaveText("3 changes waiting");

  await page.getByRole("button", { name: "Go online" }).click();
  await expect(badge).toContainText("Synced");
  await expect(waiting).toBeHidden();
  for (const { block } of [a, b]) {
    await expect(block("start")).toHaveText("Start writing here: Ana");
    await expect(block("title")).toHaveText("Welcome to Molat (Ben)");
  }
  expect(await page.evaluate(() => JSON.stringify(window.molatDemo.a.doc) === JSON.stringify(window.molatDemo.b.doc))).toBe(true);
  // Connected again, and undo is still each person's own.
  await a.select("start");
  await page.keyboard.type("!");
  await expect(b.block("start")).toHaveText("Start writing here: Ana!");
  await b.select("title");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(a.block("title")).toHaveText("Welcome to Molat");
  await expect(a.block("start")).toHaveText("Start writing here: Ana!");
});

test("Ana can't start a thread while offline, and what she wrote is kept until she is back", async ({ page }) => {
  await page.getByRole("button", { name: "Go offline" }).click();
  await pane(page, "a").select("title", 0);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await page.keyboard.type("Rename?");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.getByText("Can't reach the comments service.")).toBeVisible();
  // From the keyboard's side of the page: a click outside would close the box.
  await page.evaluate(() => document.getElementById("sync-toggle")!.click());
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.locator("#pane-b-panel .molat-comment-item")).toContainText(["Rename?"]);
});

for (const width of [1280, 375]) {
  test(`Ana replies to a thread and resolves it while offline, and both are sent when she is back (${width} px wide)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    const a = pane(page, "a");
    const reply = page.getByRole("textbox", { name: "Reply" });
    const comments = page.locator(".molat-comment-popover-content:visible .molat-comment-body");
    const waiting = page.locator("#waiting-changes");
    await a.select("title", 0);
    await page.keyboard.press("ControlOrMeta+Alt+KeyM");
    await page.keyboard.type("Rename?");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(page.locator("#pane-b-panel .molat-comment-item")).toContainText(["Rename?"]);
    await page.getByRole("button", { name: "Go offline" }).click();

    // The shortcut in the commented words goes to the reply box, as it does online.
    await a.select("title");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ControlOrMeta+Alt+KeyM");
    await expect(reply).toBeFocused();
    await page.keyboard.type("Keep it.");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(comments).toHaveText(["Rename?", "Keep it."]);
    await expect(waiting).toHaveText("1 change waiting");
    await page.getByRole("button", { name: "Resolve", exact: true }).click();
    await expect(waiting).toHaveText("2 changes waiting");
    await expect(page.locator("#pane-a-panel .molat-comment-resolved")).toBeVisible();
    await expect(a.block("title")).toHaveText("Welcome to Molat");

    // Ben has neither yet.
    const b = pane(page, "b");
    await b.select("title");
    await page.keyboard.press("ArrowLeft");
    await expect(comments).toHaveText(["Rename?"]);
    await expect(page.getByRole("button", { name: "Resolve", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Go online" }).click();
    await expect(waiting).toBeHidden();
    // Everything is sent: Ben's popover shows the thread as it is when he opens it.
    await expect(page.locator("#sync-status")).toContainText("Synced");
    await b.select("start");
    await b.select("title");
    await page.keyboard.press("ArrowLeft");
    await expect(comments).toHaveText(["Rename?", "Keep it."]);
    await expect(page.getByRole("button", { name: "Reopen" })).toBeVisible();
    await expect(page.locator("#pane-a-panel .molat-comment-replies")).toHaveText("1 reply");
    await expect(b.block("title")).toHaveText("Welcome to Molat");
  });
}

test("Ana's waiting replies stay in view when the connection drops again before they are sent", async ({ page }) => {
  const a = pane(page, "a");
  const bodies = page.locator(".molat-comment-popover-content:visible .molat-comment-body");
  await a.select("title", 0);
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await page.keyboard.type("Rename?");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.locator("#pane-b-panel .molat-comment-item")).toContainText(["Rename?"]);
  await page.getByRole("button", { name: "Go offline" }).click();
  await a.select("title");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  for (const [index, body] of ["One", "Two", "Three"].entries()) {
    await page.keyboard.type(body);
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(bodies).toHaveCount(index + 2);
  }
  await page.keyboard.press("Escape");
  // Online and offline again at once, before anything could be sent.
  await page.evaluate(() => {
    const toggle = document.getElementById("sync-toggle")!;
    toggle.click();
    toggle.click();
  });
  await expect(page.locator("#waiting-changes")).toHaveText("3 changes waiting");
  await expect(page.locator("#pane-a-panel .molat-comment-replies")).toHaveText("3 replies");
  await page.keyboard.press("ControlOrMeta+Alt+KeyM");
  await expect(bodies).toHaveText(["Rename?", "One", "Two", "Three"]);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Go online" }).click();
  // Everything is sent: Ben's popover shows the thread as it is when he opens it.
  await expect(page.locator("#sync-status")).toContainText("Synced");
  const b = pane(page, "b");
  await b.select("title");
  await page.keyboard.press("ArrowLeft");
  await expect(bodies).toHaveText(["Rename?", "One", "Two", "Three"]);
});

test("a heading in the document is larger than its text, and not in the pane title's grey", async ({ page }) => {
  await pane(page, "a").select("start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("## Plan");
  for (const id of ["a", "b"]) {
    const heading = page.locator(`#pane-${id} h2`);
    await expect(heading).toHaveText("Plan");
    const [title, text] = await Promise.all([heading, page.locator(`#pane-${id} [data-block-id="start"]`)].map((block) => block.evaluate((element) => ({ size: parseFloat(getComputedStyle(element).fontSize), color: getComputedStyle(element).color }))));
    expect(title!.size).toBeGreaterThan(text!.size);
    expect(title!.color).toBe(text!.color);
  }
});

/** Downloads the document in the format the menu calls `item`, and reads the file. */
async function downloaded(page: Page, item: string): Promise<{ name: string; buffer: Buffer }> {
  await page.getByRole("button", { name: "Download", exact: true }).click();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: item, exact: true }).click()]);
  return { name: download.suggestedFilename(), buffer: readFileSync((await download.path())!) };
}

const pngStart = "89504e470d0a1a0a";

test("the Download menu saves the document as Word, PDF, OpenDocument and an e-book, each with its picture", async ({ page }) => {
  const word = await downloaded(page, "Word (.docx)");
  expect(word.name).toBe("document.docx");
  const wordFiles = unzipSync(word.buffer);
  expect(strFromU8(wordFiles["word/document.xml"]!)).toContain("Welcome to Molat");
  // Not every program that opens these takes an SVG: the picture is drawn as a PNG.
  expect(Buffer.from(wordFiles["word/media/image1.png"]!.slice(0, 8)).toString("hex")).toBe(pngStart);

  const pdf = await downloaded(page, "PDF");
  expect(pdf.name).toBe("document.pdf");
  expect(pdf.buffer.toString("latin1").slice(0, 5)).toBe("%PDF-");
  expect(pdf.buffer.toString("latin1")).toMatch(/\/Subtype\s*\/Image[^>]*\/Width 640/);

  const odt = await downloaded(page, "OpenDocument (.odt)");
  expect(odt.name).toBe("document.odt");
  expect(Buffer.from(unzipSync(odt.buffer)["Pictures/image1.png"]!.slice(0, 8)).toString("hex")).toBe(pngStart);

  const book = await downloaded(page, "E-book (.epub)");
  expect(book.name).toBe("document.epub");
  // The file type is stored first, as plain text.
  expect(book.buffer.toString("latin1").slice(30, 58)).toBe("mimetypeapplication/epub+zip");
  const bookFiles = unzipSync(book.buffer);
  expect(Object.keys(bookFiles)).toContain("EPUB/chapter-1.xhtml");
  expect(Object.keys(bookFiles).filter((name) => /image-\d+\.svg$/.test(name))).toHaveLength(1);
});

test("a download asks for no picture of another site, and writes the alt text of one that can't be had", async ({ page }) => {
  await page.route("https://pictures.example/**", (route) => route.abort());
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const picture = (id: string, src: string) => ({ type: "insert_block" as const, parentId: null, index: 0, block: { id, type: "image", attrs: { src, alt: `alt of ${id}`, width: 20, height: 20 } } });
    editor.apply({ ops: [picture("elsewhere", "https://pictures.example/a.png"), picture("gone", "./no-such-picture.png")], actor: editor.actor });
  });
  await expect(page.locator('#pane-a [data-block-id="elsewhere"]')).toBeAttached();
  const asked: string[] = [];
  page.on("request", (request) => asked.push(request.url()));
  const odt = await downloaded(page, "OpenDocument (.odt)");
  const xml = strFromU8(unzipSync(odt.buffer)["content.xml"]!);
  expect(asked.filter((url) => url.startsWith("https://pictures.example/"))).toEqual([]);
  expect(xml).toContain(">alt of gone</text:p>");
  // Linked, as the page does.
  expect(xml).toContain('xlink:href="https://pictures.example/a.png"');
});

test("a picture without a size keeps its shape in each file, and a damaged one leaves its alt text", async ({ page }) => {
  await page.route("**/broken.png", (route) => route.fulfill({ contentType: "image/png", body: "not a picture" }));
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const picture = (id: string, src: string) => ({ type: "insert_block" as const, parentId: null, index: 0, block: { id, type: "image", attrs: { src, alt: `alt of ${id}` } } });
    editor.apply({ ops: [{ type: "remove_block", blockId: "photo" }, picture("broken", "./broken.png"), picture("hills", "./hills.svg")], actor: editor.actor });
  });
  const odt = strFromU8(unzipSync((await downloaded(page, "OpenDocument (.odt)")).buffer)["content.xml"]!);
  const word = strFromU8(unzipSync((await downloaded(page, "Word (.docx)")).buffer)["word/document.xml"]!);
  const [, width, height] = /svg:width="([\d.]+)in" svg:height="([\d.]+)in"/.exec(odt)!;
  const [, cx, cy] = /<wp:extent cx="(\d+)" cy="(\d+)"/.exec(word)!;
  // hills.svg is 640 by 360.
  expect(Number(width) / Number(height)).toBeCloseTo(16 / 9, 2);
  expect(Number(cx) / Number(cy)).toBeCloseTo(16 / 9, 2);
  expect(odt.match(/<draw:frame/g)).toHaveLength(1);
  expect(odt).toContain(">alt of broken</text:p>");
  expect(word.match(/<w:drawing>/g)).toHaveLength(1);
  expect(word).toContain("alt of broken");
});

test("the PDF has every letter, right-aligned numbers in one piece, and page numbers", async ({ page }) => {
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const cell = (id: string, column: string, text: string) => ({ id, type: "table_cell", attrs: { column, colspan: 1, rowspan: 1 }, children: [{ id: `${id}-text`, type: "paragraph", content: [{ text }] }] });
    const names = Array.from({ length: 10 }, (_, i) => `letters-column${i}`);
    const table = {
      id: "letters-table",
      type: "table",
      children: [
        ...names.map((id) => ({ id, type: "table_column", attrs: { width: null, header: false, align: "right" } })),
        { id: "letters-row", type: "table_row", attrs: { header: false }, children: names.map((column, i) => cell(`letters-cell${i}`, column, `${i},848,818`)) },
      ],
    };
    const paragraph = { id: "letters", type: "paragraph", content: [{ text: "Łódź, Ώρα, Київ, 50 ≥ 40 → ★" }] };
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: paragraph }, { type: "insert_block", parentId: null, index: 1, block: table }], actor: editor.actor });
  });
  const { pageCount, pageTexts, text } = await readPdf(new Uint8Array((await downloaded(page, "PDF")).buffer));
  expect(text).toContain("Łódź, Ώρα, Київ, 50 ≥ 40 → ★");
  for (let i = 0; i < 10; i++) expect(text).toContain(`${i},848,818`);
  expect(pageTexts[0]).toContain(`1 / ${pageCount}`);
});

test("the Download menu animates for a mouse and not for a key", async ({ page }) => {
  const button = page.getByRole("button", { name: "Download", exact: true });
  const menu = page.getByRole("menu", { name: "Download" });
  await button.click();
  await expect(menu).not.toHaveAttribute("data-molat-instant");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await button.press("Enter");
  await expect(menu).toHaveAttribute("data-molat-instant");
  expect(await menu.evaluate((element) => getComputedStyle(element).transitionDuration)).toBe("0s");
});

test("the OpenDocument download is a file that Open ODT brings back, and one undo takes that away", async ({ page }) => {
  const { buffer } = await downloaded(page, "OpenDocument (.odt)");
  const saved = { name: "document.odt", mimeType: "application/vnd.oasis.opendocument.text", buffer };
  expect(saved.buffer.toString("latin1").slice(30, 77)).toBe("mimetypeapplication/vnd.oasis.opendocument.text");

  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    editor.apply({ ops: [{ type: "remove_block", blockId: "title" }], actor: editor.actor });
  });
  const title = (id: PaneId) => page.locator(`#pane-${id}`).getByRole("heading", { name: "Welcome to Molat" });
  await expect(title("a")).toHaveCount(0);

  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("button", { name: "Open ODT" }).click()]);
  await chooser.setFiles(saved);
  await expect(page.locator("#file-status")).toHaveText("Opened document.odt");
  await expect(title("a")).toBeVisible();
  await expect(title("b")).toBeVisible();
  await expect(page.locator("#pane-a").getByText("Undo only takes back your own edits.")).toBeVisible();

  await page.evaluate(() => void window.molatDemo.a.command("undo"));
  await expect(title("a")).toHaveCount(0);
  await expect(page.locator("#pane-b").getByText("Undo only takes back your own edits.")).toBeVisible();
});

test("Open ODT says what is wrong with a file it can't read, and is off while the pane is read-only", async ({ page }) => {
  await page.locator("#odt-file").setInputFiles({ name: "notes.odt", mimeType: "text/plain", buffer: Buffer.from("not a zip") });
  await expect(page.locator("#file-status")).toContainText("The file is not a readable zip package");
  await expect(page.locator("#pane-a").getByRole("heading", { name: "Welcome to Molat" })).toBeVisible();
  await page.getByLabel("Read-only").check();
  await expect(page.getByRole("button", { name: "Open ODT" })).toBeDisabled();
});

test("the sample answer arrives after the caret's block, for both people, and one undo takes it out", async ({ page }) => {
  const types = (pane: "a" | "b") => page.evaluate((pane) => window.molatDemo[pane].doc.blocks.map(({ type }) => type), pane);
  await page.waitForFunction(() => !!window.molatDemo);
  const before = await types("b");
  await page.getByRole("button", { name: "Stream sample answer" }).click();
  await expect(page.locator("#pane-b").getByText("That is all.")).toBeVisible({ timeout: 15_000 });
  expect(await types("b")).toHaveLength(before.length + 8);
  await page.evaluate(() => window.molatDemo.a.run("undo"));
  await expect.poll(() => types("b")).toEqual(before);
});

test("a sample answer that loads slowly starts once, and one that can't be loaded can be asked for again", async ({ page }) => {
  await page.waitForFunction(() => !!window.molatDemo);
  let answers = 0;
  await page.route("**/sample-answer*", async (route) => {
    if (++answers === 1) return route.abort();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.continue();
  });
  const ask = page.getByRole("button", { name: "Stream sample answer" });
  await ask.click();
  await expect(page.getByText("The sample answer could not be loaded. Try again.")).toBeVisible();
  await ask.click();
  await ask.click();
  await expect(page.locator("#pane-b").getByText("That is all.")).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("#pane-b").getByRole("heading", { name: "Sample answer" })).toHaveCount(1);
  await expect(page.getByText("could not be loaded")).toBeHidden();
});
