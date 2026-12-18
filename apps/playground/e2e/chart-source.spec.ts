// A chart that follows a table block, in a real browser: it redraws when the table is edited (and on undo),
// and keeps its last data with a note when the table is deleted.
import { expect, test } from "./fixtures.ts";

test("a chart follows its table, redraws on an edit and on undo, and keeps its last data when the table is deleted", async ({ page, inputMode }) => {
  await page.goto(`/?input=${inputMode}`);
  await page.waitForFunction(() => !!window.molatDemo);
  await page.evaluate(() => {
    const editor = window.molatDemo.a;
    const cell = (id: string, text: string, column: string, type = "table_cell") => ({ id, type, attrs: { column }, children: [{ id: `${id}p`, type: "paragraph", content: [{ text }] }] });
    const row = (id: string, texts: string[], header = false) => ({
      id,
      type: "table_row",
      ...(header ? { attrs: { header: true } } : {}),
      children: texts.map((text, c) => cell(`${id}${c}`, text, `sc${c}`, header ? "table_header" : "table_cell")),
    });
    const table = { id: "src", type: "table", children: [{ id: "sc0", type: "table_column" }, { id: "sc1", type: "table_column" }, row("sh", ["Region", "Sales"], true), row("sa", ["North", "10"]), row("sb", ["South", "25"])] };
    const caret = { blockId: "start", offset: 0 };
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: table }], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } });
    const made = editor.run("insertChart", { after: "src", source: { tableId: "src" } });
    if (!made.ok) throw new Error(made.error.message);
  });
  const chart = page.locator("#pane-a molat-chart");
  await expect(chart.locator("svg").first()).toBeVisible();
  const data = chart.locator(".data");
  await chart.locator("summary").click();
  await expect(data).toContainText("25");
  const note = chart.locator(".source-note");
  await expect(note).toBeHidden();

  // Typing in the table's cell redraws the chart.
  await page.evaluate(() => window.molatDemo.a.apply({ ops: [{ type: "insert_inline", blockId: "sb1p", offset: 0, inlines: [{ text: "9" }] }], actor: window.molatDemo.a.actor }));
  await expect(data).toContainText("925");
  await page.evaluate(() => window.molatDemo.a.run("undo"));
  await expect(data).not.toContainText("925");
  await expect(data).toContainText("25");

  // Deleting the table keeps the chart, its data and a note.
  await page.evaluate(() => window.molatDemo.a.apply({ ops: [{ type: "remove_block", blockId: "src" }], actor: window.molatDemo.a.actor }));
  await expect(note).toBeVisible();
  await expect(note).toContainText("missing");
  await expect(chart.locator("svg").first()).toBeVisible();
  await expect(data).toContainText("North");
  await page.evaluate(() => window.molatDemo.a.run("undo"));
  await expect(note).toBeHidden();
});
