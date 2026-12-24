// The chart block's editor panel, in a real browser: insert the sample chart, open the panel, change the type, apply.
import { expect, test } from "./fixtures.ts";

test("inserts the sample chart, opens its panel, changes the type and applies it in one undo step", async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const caret = { blockId: "start", offset: 0 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    editor.run("insertChart", { sample: true });
  });
  const chartType = () => page.evaluate(() => (window.molatDemo.a.doc.blocks.find((block) => block.type === "chart")!.attrs!.spec as { type: string }).type);
  const chart = page.locator("#pane-a molat-chart");
  await expect(chart.locator("svg").first()).toBeVisible();
  expect(await chartType()).toBe("line");

  await chart.locator("button.edit").click();
  const panel = page.locator(".molat-chart-panel-content:visible");
  await expect(panel).toBeVisible();
  // There is no file to remove yet.
  await expect(panel.locator('[data-action="detach"]')).toBeHidden();
  await expect(panel.locator('button[data-type="line"]')).toHaveAttribute("aria-pressed", "true");
  await panel.locator('button[data-type="area"]').click();
  await expect(panel.locator('button[data-type="area"]')).toHaveAttribute("aria-pressed", "true");
  // Nothing has changed in the document until Apply.
  expect(await chartType()).toBe("line");
  await panel.locator('[data-action="apply"]').click();
  await expect(panel).toBeHidden();
  expect(await chartType()).toBe("area");

  await page.evaluate(() => window.molatDemo.a.run("undo"));
  expect(await chartType()).toBe("line");
});

test("Edit chart pressed before the panel has loaded opens it once it has, also after a failed load", async ({ page, inputMode }) => {
  let failures = 1;
  let letGo = () => {};
  const held = new Promise<void>((resolve) => (letGo = resolve));
  const asked: string[] = [];
  await page.route(/chart-panel[^/]*\.js/, async (route) => {
    asked.push(route.request().url());
    if (failures-- > 0) return route.abort();
    await held;
    return route.continue();
  });
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  expect(asked).toEqual([]);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const caret = { blockId: "start", offset: 0 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    editor.run("insertChart", { sample: true });
  });
  await expect.poll(() => asked.length).toBeGreaterThan(0);
  const panel = page.locator(".molat-chart-panel-content:visible");
  await page.locator("#pane-a molat-chart button.edit").click();
  await expect(panel).toHaveCount(0);
  letGo();
  await expect(panel).toBeVisible();
});

test("a chart selected with a click shows its outline, and no text selection over its labels", async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const caret = { blockId: "start", offset: 0 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    editor.run("insertChart", { sample: true });
  });
  const chart = page.locator("#pane-a molat-chart");
  await expect(chart.locator("svg").first()).toBeVisible();
  await page.locator('#pane-a [data-block-id="start"]').click();
  await page.locator('#pane-a [data-block-id="title"]').click();
  await expect(chart).not.toHaveClass(/molat-selected/);
  // Compared as pictures: the browser's own selection colour doesn't show in computed styles.
  const words = [chart.locator("summary"), chart.locator("svg text").first()];
  const pictures = async () => Promise.all(words.map(async (part) => (await part.screenshot()).toString("base64")));
  const before = await pictures();
  await chart.click({ position: { x: 2, y: 40 } });
  await expect(chart).toHaveClass(/molat-selected/);
  await expect(chart).toHaveCSS("outline-style", "solid");
  expect(await pictures()).toEqual(before);
});

test("a keystroke in a 1,000-column table redraws the panel within the time budget", async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const caret = { blockId: "start", offset: 0 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    editor.run("insertChart", { sample: true });
  });
  await page.locator("#pane-a molat-chart button.edit").click();
  const panel = page.locator(".molat-chart-panel-content:visible");
  await expect(panel).toBeVisible();
  // The most data the panel checks as it is typed (20,000 characters): 1,000 columns and a few rows.
  const milliseconds = await panel.locator("textarea").evaluate((field: HTMLTextAreaElement) => {
    const header = ["Name", ...Array.from({ length: 999 }, (_, i) => `m${i}`)].join(",");
    const rows = Array.from({ length: 6 }, (_, r) => [`r${r}`, ...Array.from({ length: 999 }, () => "1")].join(","));
    const text = [header, ...rows].join("\n");
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 4; run++) {
      field.value = text.slice(0, text.length - run);
      const start = performance.now();
      field.dispatchEvent(new Event("input", { bubbles: true }));
      fastest = Math.min(fastest, performance.now() - start);
    }
    return fastest;
  });
  expect(milliseconds).toBeLessThan(500);
});

test("attaching and removing a data file from the keyboard keeps the panel open and the focus in it", async ({ page, inputMode }) => {
  const csv = `Month,Sales\n${Array.from({ length: 30_000 }, (_, i) => `Month ${i},${i}`).join("\n")}\n`;
  await page.route("https://files.example/**", (route) => route.fulfill({ status: 200, contentType: "text/csv", headers: { "access-control-allow-origin": "*" }, body: csv }));
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const caret = { blockId: "start", offset: 0 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    editor.run("insertChart", { sample: true });
    const chartPanel = document.querySelector('molat-chart-panel[surface="pane-a"]') as unknown as { assets: unknown };
    chartPanel.assets = { upload: async () => ({ url: "https://files.example/big.csv" }) };
  });
  // Listening from here on: Playwright needs a moment to catch file choosers, and one opened before that is cancelled.
  const chooser = page.waitForEvent("filechooser");
  await page.locator("#pane-a molat-chart button.edit").click();
  const panel = page.locator(".molat-chart-panel-content:visible");
  const attach = panel.locator('[data-action="attach"]');
  const detach = panel.locator('[data-action="detach"]');
  await attach.focus();
  await page.keyboard.press("Enter");
  await (await chooser).setFiles({ name: "big.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  await expect(detach).toBeFocused();
  await expect(panel).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(panel.locator("textarea")).toBeFocused();
  await expect(panel).toBeVisible();
});

test("shows the file row only on a chart with a file, and deletes an upload that is cancelled but not one that is applied", async ({ page, inputMode }) => {
  const csv = `Month,Sales\n${Array.from({ length: 30_000 }, (_, i) => `Month ${i},${i}`).join("\n")}\n`;
  await page.route("https://files.example/**", (route) => route.fulfill({ status: 200, contentType: "text/csv", headers: { "access-control-allow-origin": "*" }, body: csv }));
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  const removed: string[] = [];
  await page.exposeFunction("fileRemoved", (url: string) => removed.push(url));
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const caret = { blockId: "start", offset: 0 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    editor.run("insertChart", { sample: true });
    let uploads = 0;
    const chartPanel = document.querySelector('molat-chart-panel[surface="pane-a"]') as unknown as { assets: unknown };
    chartPanel.assets = {
      upload: async () => ({ url: `https://files.example/${++uploads}.csv` }),
      remove: (url: string) => (window as unknown as { fileRemoved(url: string): Promise<void> }).fileRemoved(url),
    };
  });
  const chart = page.locator("#pane-a molat-chart");
  const panel = page.locator(".molat-chart-panel-content:visible");
  const detach = panel.locator('[data-action="detach"]');
  const box = panel.locator("textarea");
  const open = async () => {
    await chart.locator("button.edit").click();
    await expect(panel).toBeVisible();
  };
  const upload = async () => {
    const chooser = page.waitForEvent("filechooser");
    await panel.locator('[data-action="attach"]').click();
    await (await chooser).setFiles({ name: "big.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await expect(detach).toBeVisible();
    await expect(panel.locator(".molat-chart-file-name")).toHaveText("big.csv");
    await expect(box).toBeHidden();
    await expect(panel.locator('[data-action="attach"]')).toBeHidden();
  };
  const fileUrl = () => page.evaluate(() => (window.molatDemo.a.doc.blocks.find((block) => block.type === "chart")!.attrs!.file as { url: string } | undefined)?.url);

  await open();
  await expect(box).toBeVisible();
  await expect(detach).toBeHidden();

  await upload();
  await panel.locator('[data-action="cancel"]').click();
  await expect(panel).toBeHidden();
  await expect.poll(() => removed).toEqual(["https://files.example/1.csv"]);
  expect(await fileUrl()).toBeUndefined();

  await open();
  await expect(box).toBeVisible();
  await expect(detach).toBeHidden();

  await upload();
  await panel.locator('[data-action="apply"]').click();
  await expect(panel).toBeHidden();
  expect(await fileUrl()).toBe("https://files.example/2.csv");

  await open();
  await expect(detach).toBeVisible();
  await expect(box).toBeHidden();
  await panel.locator('[data-action="cancel"]').click();
  await expect(panel).toBeHidden();
  expect(removed).toEqual(["https://files.example/1.csv"]);
});
