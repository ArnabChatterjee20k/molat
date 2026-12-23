// The tooltip of a chart on a phone-sized page.
import { expect, test } from "./fixtures.ts";

test("stays inside a narrow chart at every x position, with each short value on one line", async ({ page, inputMode }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const caret = { blockId: "start", offset: 0 };
    editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    const y = ["Returns", "Orders from customers who bought before"];
    editor.run("insertChart", { csv: `Month,${y.join(",")}\nJanuary,1,100\nFebruary,2,200\nMarch,3,150\nApril,4,90\nMay,5,120\n`, spec: { version: 1, type: "line", x: "Month", y } });
  });
  const chart = page.locator("#pane-a molat-chart");
  const stage = chart.locator(".stage");
  const tooltip = chart.locator(".tooltip");
  await stage.focus();
  for (const [key, heading] of [["Home", "January"], ["ArrowRight", "February"], ["ArrowRight", "March"], ["ArrowRight", "April"], ["End", "May"]] as const) {
    await page.keyboard.press(key);
    await expect(tooltip).toContainText(heading);
    const shown = await tooltip.evaluate((tip) => {
      const box = tip.getBoundingClientRect();
      const around = tip.closest(".stage")!.getBoundingClientRect();
      const short = tip.querySelector(".tip-line span:last-child")!;
      return { left: box.left - around.left, right: around.right - box.right, lines: Math.round(short.getBoundingClientRect().height / parseFloat(getComputedStyle(short).lineHeight)) };
    });
    expect(shown.left, heading).toBeGreaterThanOrEqual(-0.5);
    expect(shown.right, heading).toBeGreaterThanOrEqual(-0.5);
    expect(shown.lines, heading).toBe(1);
  }
});
