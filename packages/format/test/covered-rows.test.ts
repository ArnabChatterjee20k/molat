// Tables with a row that merged cells from above cover whole. The engine takes no row without cells, so such a row goes
// and the cells over it get shorter: everything below stays in its column.
import { createEditor, defaultSchema, tableGrid, validateDoc } from "@molat/engine";
import type { Block, Doc } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown, startStreamSession, toHTML, toMarkdown } from "../src/index.ts";

type Read = typeof fromHTML;

function docOf(read: ReturnType<Read>): Doc {
  if (!read.ok) throw new Error(read.error.message);
  return read.value;
}
const html = (text: string): Doc => docOf(fromHTML(text, defaultSchema.spec));
const markdown = (text: string): Doc => docOf(fromMarkdown(text, defaultSchema.spec));

function streamed(text: string): Doc {
  const editor = createEditor({ doc: { blocks: [{ id: "p", type: "paragraph", content: [] }] } });
  const session = startStreamSession({ controller: editor, schema: editor.schema.spec, at: { after: "p" } });
  if (!session.ok) throw new Error(session.error.message);
  expect(session.value.push(text).ok).toBe(true);
  expect(session.value.finish().ok).toBe(true);
  return { blocks: editor.doc.blocks.filter((block) => block.type === "table") };
}

const textOf = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("") + (block.children ?? []).map(textOf).join("");

/** The text of the cell over each slot, row by row, of the one table in `doc`, which must be well-formed and need no repair. */
function slotsOf(doc: Doc): string[][] {
  expect(validateDoc(doc, defaultSchema).ok).toBe(true);
  expect(doc.blocks).toHaveLength(1);
  const grid = tableGrid(doc.blocks[0]!);
  if (!grid.ok) throw new Error(grid.error.message);
  expect(grid.value.problems).toEqual([]);
  const editor = createEditor({ doc });
  const before = editor.doc;
  editor.repairTables();
  expect(editor.doc).toBe(before);
  return grid.value.rows.map((_, r) => grid.value.columns.map((_, c) => textOf(grid.value.cellAt(r, c)!.block)));
}

const covered = '<table><tr><td rowspan="2">a</td><td rowspan="2">b</td></tr><tr></tr><tr><td>c</td><td>d</td></tr></table>';

describe("a row covered whole by merged cells", () => {
  test.each<[string, (text: string) => Doc]>([["HTML", html], ["Markdown", markdown], ["a streamed answer", streamed]])("goes from a table in %s, and the rows below stay in their columns", (_, read) => {
    expect(slotsOf(read(covered))).toEqual([["a", "b"], ["c", "d"]]);
  });

  test("goes from Molat's own long form of a table, where cells name their columns by id", () => {
    const cell = (id: string, column: string, rowspan = 1): Block => ({ id, type: "table_cell", attrs: { column, rowspan }, children: [{ id: `${id}p`, type: "paragraph", content: [{ text: id }] }] });
    const table = (...rows: Block[][]): Doc => ({
      blocks: [{ id: "t", type: "table", children: [{ id: "k1", type: "table_column" }, { id: "k2", type: "table_column" }, ...rows.map((children, i): Block => ({ id: `r${i}`, type: "table_row", children }))] }],
    });
    // Two covered rows in one cell, one of them in the other.
    const doc = table([cell("a", "k1", 4), cell("b", "k2", 2)], [], [cell("c", "k2", 2)], [], [cell("d", "k1"), cell("e", "k2")]);
    for (const ids of [true, false]) expect(slotsOf(markdown(toMarkdown(doc, { ids })))).toEqual([["a", "b"], ["a", "c"], ["d", "e"]]);
    expect(slotsOf(html(toHTML(doc)))).toEqual([["a", "b"], ["a", "c"], ["d", "e"]]);
  });

  test("at the end of the table goes too", () => {
    expect(slotsOf(html('<table><tr><td rowspan="3">a</td><td rowspan="9">b</td></tr><tr></tr><tr></tr></table>'))).toEqual([["a", "b"]]);
  });

  test("many of them under cells with huge spans are read within the time budget", () => {
    // Just under the most cells a table may have, counting those under a merged one.
    const text = `<table><tr>${'<td rowspan="999999999">x</td>'.repeat(5)}</tr>${`<tr class="${"r".repeat(40)}"></tr>`.repeat(3_900)}</table>`;
    expect(text.length).toBeGreaterThan(180_000);
    let doc: Doc | undefined;
    expect(timeFastest(() => (doc = html(text))).ms).toBeLessThan(timeBudgetMs());
    expect(slotsOf(doc!)).toHaveLength(1);
  });
});

/** A table filled with merged cells of random sizes: each row's cells, and the name of the cell over each slot. */
const mergedTable = fc
  .record({ rows: fc.integer({ min: 1, max: 6 }), columns: fc.integer({ min: 1, max: 4 }), sizes: fc.array(fc.tuple(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 3 })), { minLength: 24, maxLength: 24 }) })
  .map(({ rows, columns, sizes }) => {
    const slots = Array.from({ length: rows }, () => new Array<string>(columns).fill(""));
    const written: string[] = [];
    let next = 0;
    for (let r = 0; r < rows; r++) {
      let row = "";
      for (let c = 0; c < columns; c++) {
        if (slots[r]![c] !== "") continue;
        const [height, width] = sizes[next]!;
        const name = `c${next++}`;
        const rowspan = Math.min(height, rows - r);
        let colspan = 1;
        while (colspan < width && slots[r]![c + colspan] === "") colspan++;
        for (let i = 0; i < rowspan; i++) slots[r + i]!.fill(name, c, c + colspan);
        row += `<td colspan="${colspan}" rowspan="${rowspan}">${name}</td>`;
      }
      written.push(row);
    }
    return { text: `<table>${written.map((row) => `<tr>${row}</tr>`).join("")}</table>`, slots: slots.filter((_, r) => written[r] !== "") };
  });

test("random tables with merged cells keep every cell in its place, and their shape however often they are saved", () => {
  fc.assert(
    fc.property(mergedTable, ({ text, slots }) => {
      for (const read of [html, markdown, streamed]) {
        const doc = read(text);
        expect(slotsOf(doc)).toEqual(slots);
        expect(markdown(toMarkdown(doc, { ids: true }))).toEqual(doc);
        expect(html(toHTML(doc))).toEqual(doc);
        expect(slotsOf(markdown(toMarkdown(doc, { ids: false })))).toEqual(slots);
      }
    }),
    { numRuns: propertyRuns() },
  );
}, 60_000);
