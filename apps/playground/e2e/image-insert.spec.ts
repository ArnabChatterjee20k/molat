// The slash menu's Image popover with a file: chosen with the picker or pasted, uploaded through the playground's
// molat-server asset store (answered here by a stand-in for `POST /assets/<documentId>`), and inserted with its size.
import { deflateSync } from "node:zlib";
import type { Page, Route } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

/** A solid PNG of the given size. */
function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes: Buffer) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x60)]);
  const pixels = deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", pixels), chunk("IEND", Buffer.alloc(0))]);
}

/**
 * Answers the playground's uploads the way molat-server does: `201 { url }` for a POST, then the stored bytes.
 * Reading a stored image waits until `release()`, so the test can look at the page before the picture loads.
 */
async function standInAssetServer(page: Page) {
  const stored = new Map<string, Buffer>();
  const uploads: { path: string; authorization: string | null }[] = [];
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route((url) => url.pathname.startsWith("/assets/"), async (route: Route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "POST") {
      uploads.push({ path, authorization: request.headers()["authorization"] ?? null });
      const url = `${path}/${stored.size + 1}.png`;
      stored.set(url, request.postDataBuffer() ?? Buffer.alloc(0));
      await route.fulfill({ status: 201, contentType: "application/json", body: JSON.stringify({ url }) });
      return;
    }
    const body = stored.get(path);
    if (!body) return route.fulfill({ status: 404 });
    await released;
    await route.fulfill({ status: 200, contentType: "image/png", body });
  });
  return { uploads, release };
}

/** Focuses Ana's pane with the caret at the end of a top-level paragraph, through her editor. */
function caretAtEndOf(page: Page, blockId: string): Promise<void> {
  return page.evaluate((blockId) => {
    const editor = window.molatDemo.a;
    const block = editor.doc.blocks.find((candidate) => candidate.id === blockId)!;
    const end = (block.content ?? []).reduce((length, inline) => length + ("text" in inline ? inline.text.length : 1), 0);
    (document.getElementById("pane-a") as HTMLElement & { view: { focus(): void } }).view.focus();
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: { blockId, offset: end }, head: { blockId, offset: end } } });
  }, blockId);
}

/** The attrs of the image blocks in Ana's document, without the demo's own picture. */
function imageAttrs(page: Page): Promise<Record<string, unknown>[]> {
  return page.evaluate(() => {
    const found: Record<string, unknown>[] = [];
    const walk = (blocks: typeof window.molatDemo.a.doc.blocks) => {
      for (const block of blocks) {
        if (block.type === "image" && block.id !== "photo") found.push({ ...block.attrs });
        walk(block.children ?? []);
      }
    };
    walk(window.molatDemo.a.doc.blocks);
    return found;
  });
}

/** Pastes a PNG where the focus is. */
function pasteImage(page: Page, image: Buffer): Promise<void> {
  return page.evaluate((bytes) => {
    let target = document.activeElement;
    while (target?.shadowRoot?.activeElement) target = target.shadowRoot.activeElement;
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], "pasted.png", { type: "image/png" }));
    target!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true, composed: true }));
  }, [...image]);
}

test.beforeEach(async ({ browserName }) => {
  test.skip(browserName !== "chromium", "Chrome is the only supported browser for now.");
});

test("an image file chosen in the Image popover is uploaded and inserted with its size, and its space is held while it loads", async ({ page, inputMode: mode }) => {
  const server = await standInAssetServer(page);
  await page.goto(`/?input=${mode}#token=e2e-token`);
  await page.waitForFunction(() => !!window.molatDemo);

  // Listening from here on: Playwright needs a moment to catch file choosers, and one opened before that is cancelled.
  const chooser = page.waitForEvent("filechooser");
  // A new line between the intro and the list below it.
  await caretAtEndOf(page, "intro");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/img");
  await expect(page.getByRole("option", { name: "Image" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Paste an image link")).toBeVisible();

  // The popover offers a file next to the link; the picker's file is uploaded with the playground's token.
  const choose = page.getByRole("button", { name: "Upload an image" });
  await expect(choose).toBeVisible();
  await choose.click();
  await (await chooser).setFiles({ name: "wide.png", mimeType: "image/png", buffer: png(320, 160) });

  const image = page.locator("#pane-a figure:not([data-block-id=photo]) img");
  await expect(image).toHaveAttribute("src", /\/assets\/playground-welcome\/1\.png$/);
  expect(server.uploads).toEqual([{ path: "/assets/playground-welcome", authorization: "Bearer e2e-token" }]);
  expect(await imageAttrs(page)).toEqual([{ src: expect.stringMatching(/\/assets\/playground-welcome\/1\.png$/), width: 320, height: 160 }]);
  await expect(image).toHaveAttribute("width", "320");
  await expect(image).toHaveAttribute("height", "160");
  // The popover is gone, the focus is back in the text, and the "/img" typed is gone.
  await expect(choose).toBeHidden();
  await expect(page.getByRole("textbox", { name: "Ana" })).toBeFocused();
  await expect(page.locator("#pane-a")).not.toContainText("/img");

  // Before the picture arrives its box already has the picture's shape, so what follows it doesn't move when it loads.
  const shape = () => image.evaluate((img: HTMLImageElement) => ({ isLoaded: img.complete && img.naturalWidth > 0, width: img.getBoundingClientRect().width, height: img.getBoundingClientRect().height }));
  const list = page.locator('#pane-a [data-block-id="tips"]');
  const below = () => list.evaluate((element) => element.getBoundingClientRect().top);
  const before = await shape();
  expect(before.isLoaded).toBe(false);
  expect(before.height).toBeGreaterThan(0);
  expect(before.width / before.height).toBeCloseTo(2, 1);
  const topBefore = await below();
  server.release();
  await expect.poll(async () => (await shape()).isLoaded).toBe(true);
  expect(await below()).toBe(topBefore);
  // Ben's pane gets the same block, size included.
  await expect(page.locator("#pane-b figure:not([data-block-id=photo]) img")).toHaveAttribute("height", "160");
});

test("an image pasted into the text is uploaded and inserted at the caret with its size", async ({ page, inputMode: mode }) => {
  const server = await standInAssetServer(page);
  server.release();
  await page.goto(`/?input=${mode}#token=e2e-token`);
  await page.waitForFunction(() => !!window.molatDemo);

  await caretAtEndOf(page, "start");
  await pasteImage(page, png(90, 120));

  await expect(page.locator("#pane-a figure:not([data-block-id=photo]) img")).toHaveAttribute("src", /\/assets\/playground-welcome\/1\.png$/);
  expect(await imageAttrs(page)).toEqual([{ src: expect.stringMatching(/\/assets\/playground-welcome\/1\.png$/), width: 90, height: 120 }]);
  expect(server.uploads).toHaveLength(1);
  await expect(page.getByRole("textbox", { name: "Ana" })).toBeFocused();
});

test("an image pasted from a control in a custom block's shadow root, or while an input method composes, is not uploaded", async ({ page, inputMode: mode }) => {
  const server = await standInAssetServer(page);
  server.release();
  await page.goto(`/?input=${mode}#token=e2e-token`);
  await page.waitForFunction(() => !!window.molatDemo);
  await caretAtEndOf(page, "start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/chart");
  await expect(page.getByRole("option", { name: "Chart" })).toBeVisible();
  await page.keyboard.press("Enter");
  const chart = page.locator("#pane-a molat-chart");
  await expect(chart.locator("svg").first()).toBeVisible();
  for (const tag of ["input", "button"]) {
    await chart.evaluate((element, tag) => {
      const control = document.createElement(tag);
      element.shadowRoot!.append(control);
      control.focus();
    }, tag);
    await pasteImage(page, png(90, 120));
  }

  await caretAtEndOf(page, "start");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.imeSetComposition", { text: "に", selectionStart: 1, selectionEnd: 1 });
  await pasteImage(page, png(90, 120));
  await cdp.send("Input.insertText", { text: "に" });
  expect(server.uploads).toEqual([]);

  // The same paste in the text is.
  await caretAtEndOf(page, "start");
  await pasteImage(page, png(90, 120));
  await expect.poll(() => imageAttrs(page)).toHaveLength(1);
  expect(server.uploads).toHaveLength(1);
});

test("without somewhere to upload to, the Image popover takes a link only", async ({ page, inputMode: mode }) => {
  await page.goto(`/?input=${mode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await caretAtEndOf(page, "start");
  await page.keyboard.press("Enter");
  await page.keyboard.type("/img");
  await expect(page.getByRole("option", { name: "Image" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("Paste an image link")).toBeVisible();
  await expect(page.getByRole("button", { name: "Upload an image" })).toBeHidden();
});

for (const width of [1280, 375]) {
  test(`an entry chosen while a failed upload is reported takes what is typed next into its field (${width} px wide)`, async ({ page, inputMode: mode }) => {
    await page.setViewportSize({ width, height: 812 });
    let fail!: () => void;
    const failed = new Promise<void>((resolve) => (fail = resolve));
    await page.route((url) => url.pathname.startsWith("/assets/"), async (route) => {
      await failed;
      await route.fulfill({ status: 503 });
    });
    await page.goto(`/?input=${mode}#token=e2e-token`);
    await page.waitForFunction(() => !!window.molatDemo);
    await caretAtEndOf(page, "intro");
    await page.keyboard.press("Enter");
    await pasteImage(page, png(90, 120));
    const popover = page.locator(".molat-slash-prompt-content:visible");
    // Back in the text while it uploads: the failure is then reported without taking the focus.
    await expect(popover).toContainText("Uploading");
    await page.keyboard.press("Escape");
    await expect(popover).toBeHidden();
    await expect(page.getByRole("textbox", { name: "Ana" })).toBeFocused();
    fail();
    await expect(popover.getByRole("alert")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Ana" })).toBeFocused();

    await page.keyboard.type("/img");
    await expect(page.getByRole("option", { name: "Image" })).toBeVisible();
    await page.keyboard.press("Enter");
    await page.keyboard.type("https://example.com/a.png");
    await expect(page.getByLabel("Paste an image link")).toBeFocused();
    await expect(page.getByLabel("Paste an image link")).toHaveValue("https://example.com/a.png");
    await expect(page.locator("#pane-a")).not.toContainText("example.com");
    await expect(popover.getByRole("alert")).toBeHidden();
    // Beside the line the entry was chosen on.
    const box = (await popover.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  });
}
