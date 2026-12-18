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
