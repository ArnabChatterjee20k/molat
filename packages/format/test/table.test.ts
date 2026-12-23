// Tables in Markdown and HTML: anchored tables read and written with every feature, GFM when it
// fits, messy HTML laid out as a browser would, and the worst cases within budget (#270).
import { describe, expect, test } from "vitest";
import { createSchema, defaultSchemaSpec, tableGrid } from "@molat/engine";
import type { Block, Doc, JsonValue, Mark } from "@molat/engine";
import { loadInEditor } from "../../../test-support/editor-load.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { doc, unwrap } from "./docs.ts";
import { countingIds } from "./schema.ts";

const spec = defaultSchemaSpec;
const engineSchema = createSchema(spec);
const budget = timeBudgetMs();

/** Times a read after one warm-up run; the faster of two timed runs is kept. */
const timed = <T>(read: () => T): { result: T; ms: number } => {
  read();
  let ms = Number.POSITIVE_INFINITY;
  let result!: T;
  for (let run = 0; run < 2; run++) {
    const start = performance.now();
    result = read();
    ms = Math.min(ms, performance.now() - start);
  }
  return { result, ms };
};

// Builders. Ids are `<table>-c<column>`, `<table>-r<row>`, `<table>-<row>-<column>` and `…p` for the paragraph.
type Attrs = Record<string, JsonValue>;
const para = (id: string, text: string, marks?: Mark[]): Block => ({ id, type: "paragraph", content: text ? [marks ? { text, marks } : { text }] : [] });
const column = (table: string, c: number, attrs?: Attrs): Block => ({ id: `${table}-c${c}`, type: "table_column", ...(attrs ? { attrs } : {}) });
const cell = (table: string, r: number, c: number, text: string, attrs: Attrs = {}, type = "table_cell"): Block => ({
  id: `${table}-${r}-${c}`,
  type,
  attrs: { column: `${table}-c${c}`, ...attrs },
  children: [para(`${table}-${r}-${c}p`, text)],
});
const cellOf = (table: string, r: number, c: number, children: Block[]): Block => ({ id: `${table}-${r}-${c}`, type: "table_cell", attrs: { column: `${table}-c${c}` }, children });
const row = (table: string, r: number, cells: Block[], header = false): Block => ({ id: `${table}-r${r}`, type: "table_row", ...(header ? { attrs: { header: true } } : {}), children: cells });
const tableBlock = (id: string, children: Block[]): Block => ({ id, type: "table", children });
const caption = (table: string, text: string, marks?: Mark[]): Block => ({ id: `${table}-cap`, type: "table_caption", content: marks ? [{ text: "A " }, { text, marks }] : [{ text }] });

/** A table GFM holds: aligned columns, a header row, a body row with an empty cell. */
const aligned = (id = "al"): Block =>
  tableBlock(id, [
    column(id, 0, { align: "left" }),
    column(id, 1, { align: "center" }),
    column(id, 2, { align: "right" }),
    row(id, 0, [cell(id, 0, 0, "a"), cell(id, 0, 1, "b"), cell(id, 0, 2, "c")], true),
    row(id, 1, [cell(id, 1, 0, "1"), cell(id, 1, 1, ""), cell(id, 1, 2, "3|4 *x*")]),
  ]);

/** Every feature GFM can't hold, in one table. */
const kitchenSink = (): Block =>
  tableBlock("ks", [
    caption("ks", "Totals"),
    column("ks", 0, { width: 120, header: true }),
    column("ks", 1, { align: "center" }),
    column("ks", 2),
    row("ks", 0, [cell("ks", 0, 0, "Name"), cell("ks", 0, 1, "Q1", { colspan: 2 })], true),
    row("ks", 1, [cell("ks", 1, 0, "Ann"), cell("ks", 1, 1, "1"), cell("ks", 1, 2, "2")]),
  ]);

/** Tables that are written in the fallback syntax, each for one feature. */
const features: Record<string, () => Block> = {
  "alignment (a GFM table)": aligned,
  "a header column": () => tableBlock("hc", [column("hc", 0, { header: true }), column("hc", 1), row("hc", 0, [cell("hc", 0, 0, "h1"), cell("hc", 0, 1, "h2")], true), row("hc", 1, [cell("hc", 1, 0, "k"), cell("hc", 1, 1, "v")])]),
  "column widths": () => tableBlock("wd", [column("wd", 0, { width: 120 }), column("wd", 1, { width: 80.5 }), row("wd", 0, [cell("wd", 0, 0, "a"), cell("wd", 0, 1, "b")], true)]),
  "colspan and rowspan": () =>
    tableBlock("sp", [
      column("sp", 0),
      column("sp", 1),
      column("sp", 2),
      row("sp", 0, [cell("sp", 0, 0, "A", { colspan: 2 }), cell("sp", 0, 2, "C")], true),
      row("sp", 1, [cell("sp", 1, 0, "x"), cell("sp", 1, 1, "y", { rowspan: 2 }), cell("sp", 1, 2, "z")]),
      row("sp", 2, [cell("sp", 2, 0, "p"), cell("sp", 2, 2, "q")]),
    ]),
  "a caption with marks": () => tableBlock("cp", [caption("cp", "caption", [{ type: "bold" }]), column("cp", 0), row("cp", 0, [cell("cp", 0, 0, "a")], true)]),
  "header rows anywhere and header cells outside them": () =>
    tableBlock("hr", [
      column("hr", 0),
      column("hr", 1),
      row("hr", 0, [cell("hr", 0, 0, "H", {}, "table_header"), cell("hr", 0, 1, "I")], true),
      row("hr", 1, [cell("hr", 1, 0, "s", {}, "table_header"), cell("hr", 1, 1, "t")]),
      row("hr", 2, [cell("hr", 2, 0, "u"), cell("hr", 2, 1, "v")], true),
      row("hr", 3, [cell("hr", 3, 0, "w"), cell("hr", 3, 1, "x")]),
    ]),
  "no header row": () => tableBlock("nh", [column("nh", 0), column("nh", 1), row("nh", 0, [cell("nh", 0, 0, "a"), cell("nh", 0, 1, "b")]), row("nh", 1, [cell("nh", 1, 0, "c"), cell("nh", 1, 1, "d")])]),
  "cells with several blocks and a nested table": () =>
    tableBlock("mp", [
      column("mp", 0),
      column("mp", 1),
      row("mp", 0, [cell("mp", 0, 0, "a"), cell("mp", 0, 1, "b")], true),
      row("mp", 1, [
        cellOf("mp", 1, 0, [para("mp-1-0p", "one"), para("mp-1-0q", "two")]),
        cellOf("mp", 1, 1, [tableBlock("in", [column("in", 0), row("in", 0, [cell("in", 0, 0, "inner")], true)])]),
      ]),
    ]),
  "a column after a row": () =>
    tableBlock("ca", [
      column("ca", 0),
      row("ca", 0, [cell("ca", 0, 0, "a"), cell("ca", 0, 1, "b")], true),
      column("ca", 1, { align: "right" }),
      row("ca", 1, [cell("ca", 1, 0, "c"), cell("ca", 1, 1, "d")]),
    ]),
  "every feature at once": kitchenSink,
};

const textOf = (block: Block): string =>
  (block.children ?? [])
    .filter((child) => child.type === "paragraph")
    .map((paragraph) => (paragraph.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""))
    .join("|");

/** What a table means, in a form to compare: caption, column attrs, and each row's flag and cells (`td/c2/r3:text`). */
function describeTable(table: Block) {
  const result = tableGrid(table);
  if (!result.ok) throw new Error(result.error.message);
  const grid = result.value;
  return {
    caption: grid.caption ? (grid.caption.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("") : null,
    columns: grid.columns.map((c) => c.attrs ?? {}),
    problems: grid.problems,
    rows: grid.rows.map((r, index) => ({
      header: r.attrs?.header === true,
      cells: grid.cells
        .filter((c) => c.row === index)
        .map((c) => `${c.block.type === "table_header" ? "th" : "td"}${c.colspan > 1 ? `/c${c.colspan}` : ""}${c.rowspan > 1 ? `/r${c.rowspan}` : ""}:${textOf(c.block)}`),
    })),
  };
}

function tablesIn(blocks: readonly Block[]): Block[] {
  const found: Block[] = [];
  const visit = (block: Block): void => {
    if (block.type === "table") found.push(block);
    block.children?.forEach(visit);
  };
  blocks.forEach(visit);
  return found;
}

/** The engine loads the document, and every table in it covers each slot of its grid exactly once. */
function expectWellFormed(d: Doc): void {
  expect(loadInEditor(d, engineSchema).ok).toBe(true);
  for (const table of tablesIn(d.blocks)) {
    const grid = tableGrid(table);
    expect(grid.ok && grid.value.problems).toEqual([]);
  }
}

const readHtml = (html: string): Doc => unwrap(fromHTML(html, spec, { createId: countingIds() }));
const readMarkdown = (markdown: string): Doc => unwrap(fromMarkdown(markdown, spec, { createId: countingIds() }));

describe("every table feature round-trips", () => {
  describe.each(Object.entries(features))("%s", (_name, make) => {
    test("through Molat Markdown with ids, exactly", () => {
      const d = doc(make());
      expectWellFormed(d);
      expect(unwrap(fromMarkdown(toMarkdown(d, { ids: true }), spec))).toEqual(d);
    });

    test("through plain Markdown, with the same meaning", () => {
      const d = doc(make());
      const back = readMarkdown(toMarkdown(d));
      expectWellFormed(back);
      expect(describeTable(back.blocks[0]!)).toEqual(describeTable(d.blocks[0]!));
    });

    test("through HTML, exactly", () => {
      const d = doc(make());
      expect(unwrap(fromHTML(toHTML(d), spec))).toEqual(d);
    });
  });

  test("a copy of a table keeps its cells in the copy's own columns", () => {
    for (const [write, read] of [
      [(d: Doc) => toHTML(d), (text: string) => fromHTML(text, spec)],
      [(d: Doc) => toMarkdown(d, { ids: true }), (text: string) => fromMarkdown(text, spec)],
    ] as const) {
      const d = doc(kitchenSink(), aligned());
      const back = unwrap(read(`${write(d)}\n${write(d)}`));
      expect(back.blocks.map((b) => b.type)).toEqual(["table", "table", "table", "table"]);
      expectWellFormed(back);
      expect(back.blocks.slice(2).map(describeTable)).toEqual(back.blocks.slice(0, 2).map(describeTable));
    }
  });

  test("tables in a list item and a quote keep their ids", () => {
    const d = doc(
      { id: "ul1", type: "bullet_list", children: [{ id: "li1", type: "list_item", children: [aligned("la"), para("after", "x")] }] },
      { id: "bq1", type: "blockquote", children: [aligned("qa"), kitchenSink()] },
    );
    expectWellFormed(d);
    expect(unwrap(fromMarkdown(toMarkdown(d, { ids: true }), spec))).toEqual(d);
    expect(unwrap(fromHTML(toHTML(d), spec))).toEqual(d);
  });

  test("columns whose ids Markdown can't write are still anchored", () => {
    for (const make of [aligned, kitchenSink]) {
      const d: Doc = JSON.parse(JSON.stringify(doc(make())).replaceAll(/"(al|ks)-c/g, '"$$$1-c'));
      expect(tablesIn(d.blocks)[0]!.children!.find((child) => child.type === "table_column")!.id.startsWith("$")).toBe(true);
      const back = unwrap(fromMarkdown(toMarkdown(d, { ids: true }), spec));
      expectWellFormed(back);
      expect(describeTable(back.blocks[0]!)).toEqual(describeTable(d.blocks[0]!));
    }
  });
});

describe("Markdown: GFM when the table fits, the fallback syntax otherwise", () => {
  test("a table with aligned columns is a pipe table", () => {
    expect(toMarkdown(doc(aligned()))).toBe("| a | b | c |\n| :--- | :---: | ---: |\n| 1 |  | 3\\|4 \\*x\\* |\n");
  });

  test("with ids, the table's id and its columns' ids come before it", () => {
    const markdown = toMarkdown(doc(aligned()), { ids: true });
    expect(markdown.split("\n").slice(0, 4)).toEqual([
      "<!-- b:al -->",
      "<!-- cols:al-c0 al-c1 al-c2 -->",
      "| a <!-- b:al-r0/al-0-0/al-0-0p --> | b <!-- b:al-0-1/al-0-1p --> | c <!-- b:al-0-2/al-0-2p --> |",
      "| :--- | :---: | ---: |",
    ]);
  });

  test.each(Object.entries(features).filter(([name]) => !name.startsWith("alignment")))("%s is written in the fallback syntax", (_name, make) => {
    const markdown = toMarkdown(doc(make()));
    expect(markdown).toContain("<!-- block:table");
  });

  test("a table without columns (from an older document) is written in the fallback syntax too", () => {
    const old: Block = tableBlock("old", [row("old", 0, [{ id: "o1", type: "table_header", children: [para("o1p", "a")] }])]);
    expect(toMarkdown(doc(old))).toContain("<!-- block:table");
    expect(unwrap(fromMarkdown(toMarkdown(doc(old), { ids: true }), spec))).toEqual(doc(old));
  });

  test("a table whose cells are out of column order, or whose cell names another column, is not a pipe table", () => {
    const swapped = aligned();
    const rows = swapped.children!.filter((child) => child.type === "table_row");
    const body = rows[1]!;
    const wrongOrder: Block = { ...swapped, children: [...swapped.children!.filter((child) => child.type === "table_column"), rows[0]!, { ...body, children: [...body.children!].reverse() }] };
    expect(toMarkdown(doc(wrongOrder))).toContain("<!-- block:table");
    expect(unwrap(fromMarkdown(toMarkdown(doc(wrongOrder), { ids: true }), spec))).toEqual(doc(wrongOrder));
  });
});

describe("fromMarkdown reads pipe tables into anchored tables", () => {
  test("columns, alignment and the header row", () => {
    const d = readMarkdown("| a | b | c |\n| :-- | :-: | --: |\n| 1 | 2 | 3 |\n");
    expectWellFormed(d);
    expect(describeTable(d.blocks[0]!)).toEqual({
      caption: null,
      columns: [{ align: "left" }, { align: "center" }, { align: "right" }],
      problems: [],
      rows: [
        { header: true, cells: ["td:a", "td:b", "td:c"] },
        { header: false, cells: ["td:1", "td:2", "td:3"] },
      ],
    });
  });

  test("a longer row loses its extra cells and a shorter one is padded", () => {
    const d = readMarkdown("| a | b |\n| --- | --- |\n| 1 |\n| 1 | 2 | 3 | 4 |\n");
    expectWellFormed(d);
    expect(describeTable(d.blocks[0]!).rows.map((r) => r.cells)).toEqual([
      ["td:a", "td:b"],
      ["td:1", "td:"],
      ["td:1", "td:2"],
    ]);
  });

  test("review marks in cells are dropped unless keepReviewMarks, as everywhere", () => {
    const markdown = `| <span data-mark="comment" data-attrs='{"thread":"t1"}'>c</span> | b |\n| --- | --- |\n| 1 | 2 |\n`;
    const html = `<table><tr><td><span data-mark="comment" data-attrs='{"thread":"t1"}'>c</span></td><td>b</td></tr></table>`;
    for (const read of [(options?: { keepReviewMarks: boolean }) => fromMarkdown(markdown, spec, options), (options?: { keepReviewMarks: boolean }) => fromHTML(html, spec, options)]) {
      const dropped = JSON.stringify(unwrap(read()));
      expect(dropped).not.toContain("comment");
      expect(dropped).toContain('"text":"c"');
      expect(JSON.stringify(unwrap(read({ keepReviewMarks: true })))).toContain('"thread":"t1"');
    }
  });
});

describe("toHTML writes tables with spans, scope, caption and colgroup", () => {
  test("every part in its element", () => {
    const html = toHTML(doc(kitchenSink()));
    expect(html).toContain('<caption data-block-id="ks-cap">Totals</caption>');
    expect(html).toContain(`<colgroup><col data-block-id="ks-c0" width="120" data-attrs='{"header":true}'><col data-block-id="ks-c1" align="center"><col data-block-id="ks-c2"></colgroup>`);
    expect(html).toContain(`<thead><tr data-block-id="ks-r0" data-attrs='{"header":true}'>`);
    expect(html).toContain(`<th data-block-id="ks-0-0" scope="col" data-type="table_cell" data-attrs='{"column":"ks-c0"}'>`);
    expect(html).toContain(`<th data-block-id="ks-0-1" colspan="2" scope="colgroup" data-type="table_cell" style="text-align:center" data-attrs='{"column":"ks-c1"}'>`);
    expect(html).toContain(`</thead><tr data-block-id="ks-r1">`);
    expect(html).toContain(`<th data-block-id="ks-1-0" scope="row" data-type="table_cell" data-attrs='{"column":"ks-c0"}'>`);
    expect(html).toContain(`<td data-block-id="ks-1-1" style="text-align:center" data-attrs='{"column":"ks-c1"}'>`);
  });

  test("a header cell outside a header row or column is a bare <th>; only the leading header rows are in the <thead>", () => {
    const html = toHTML(doc(features["header rows anywhere and header cells outside them"]!()));
    expect(html).toContain(`<th data-block-id="hr-1-0" data-attrs='{"column":"hr-c0"}'>`);
    expect(html).toContain(`<th data-block-id="hr-0-0" scope="col" data-attrs='{"column":"hr-c0"}'>`);
    // The second header row comes after a body row, so it is not in the <thead>.
    expect(html).toContain(`<tr data-block-id="hr-r2" data-attrs='{"header":true}'><th`);
    expect(html.match(/<thead>/g)).toHaveLength(1);
  });
});

describe("fromHTML lays out tables it did not write as a browser does", () => {
  test("ragged rows are padded to a rectangle, with no <tbody>", () => {
    const d = readHtml("<table><tr><td>a</td><td>b</td><td>c</td></tr><tr><td>d</td></tr></table>");
    expectWellFormed(d);
    expect(describeTable(d.blocks[0]!)).toEqual({
      caption: null,
      columns: [{}, {}, {}],
      problems: [],
      rows: [
        { header: false, cells: ["td:a", "td:b", "td:c"] },
        { header: false, cells: ["td:d", "td:", "td:"] },
      ],
    });
  });

  test("cells take the next free slot after rowspans from above", () => {
    const d = readHtml(`<table><tbody><tr><td rowspan="2">a</td><td colspan="2">b</td></tr><tr><td>c</td><td>d</td></tr></tbody></table>`);
    expectWellFormed(d);
    expect(describeTable(d.blocks[0]!).rows.map((r) => r.cells)).toEqual([
      ["td/r2:a", "td/c2:b"],
      ["td:c", "td:d"],
    ]);
  });

  test("a colspan into a cell from above is cut short, a span past the table is clipped", () => {
    const d = readHtml(`<table><tr><td>a</td><td rowspan="3">b</td></tr><tr><td colspan="2">c</td></tr></table>`);
    expectWellFormed(d);
    // b's rowspan 3 is clipped to the 2 rows; c's colspan 2 starts at column 0 and is cut short at b.
    expect(describeTable(d.blocks[0]!).rows.map((r) => r.cells)).toEqual([
      ["td:a", "td/r2:b"],
      ["td:c"],
    ]);
  });

  test("a huge colspan and rowspan are clipped to the table, never allocated", () => {
    const d = readHtml(`<table><tr><td colspan="999999999">x</td></tr><tr><td rowspan="999999999">a</td></tr></table>`);
    expectWellFormed(d);
    const described = describeTable(d.blocks[0]!);
    expect(described.columns).toHaveLength(1000);
    expect(described.rows[0]!.cells).toEqual(["td/c1000:x"]);
    expect(described.rows[1]!.cells).toHaveLength(1000);
    expect(described.rows[1]!.cells[0]).toBe("td:a");
  });

  test("a <thead>, <th scope>, <caption> and <colgroup> become a header row and column, caption and widths", () => {
    const html =
      `<table><caption>Cap <b>tion</b></caption><colgroup><col width="100"><col span="2" style="width: 50px"></colgroup>` +
      `<thead><tr><th scope="col">A</th><th>B</th><th>C</th></tr></thead>` +
      `<tbody><tr><th scope="row">r</th><td>1</td><td>2</td></tr></tbody></table>`;
    const d = readHtml(html);
    expectWellFormed(d);
    expect(describeTable(d.blocks[0]!)).toEqual({
      caption: "Cap tion",
      columns: [{ width: 100, header: true }, { width: 50 }, { width: 50 }],
      problems: [],
      rows: [
        { header: true, cells: ["td:A", "td:B", "td:C"] },
        { header: false, cells: ["td:r", "td:1", "td:2"] },
      ],
    });
  });

  test("a first row of only <th> is the header row; a <th> elsewhere stays a header cell", () => {
    const allHeaders = readHtml("<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>");
    expect(describeTable(allHeaders.blocks[0]!).rows).toEqual([
      { header: true, cells: ["td:A", "td:B"] },
      { header: false, cells: ["td:1", "td:2"] },
    ]);
    const stray = readHtml("<table><tr><td>x</td><th>y</th></tr><tr><td>z</td><td>w</td></tr></table>");
    expectWellFormed(stray);
    expect(describeTable(stray.blocks[0]!).rows).toEqual([
      { header: false, cells: ["td:x", "th:y"] },
      { header: false, cells: ["td:z", "td:w"] },
    ]);
  });

  test("alignment comes from align attributes and text-align styles", () => {
    const d = readHtml(`<table><tr><td align="center">a</td><td style="color: red; text-align: right">b</td></tr></table>`);
    expect(describeTable(d.blocks[0]!).columns).toEqual([{ align: "center" }, { align: "right" }]);
  });

  test("a cell keeps several paragraphs and nested tables; stray text and other markup in the table are ignored", () => {
    const d = readHtml(`<table>text<tbody><tr>between<td><p>one</p><p>two</p></td><td><table><tr><td>in</td></tr></table></td></tr></tbody><tfoot></tfoot></table>`);
    expectWellFormed(d);
    const outer = d.blocks[0]!;
    const cells = tablesIn([outer])[0]!.children!.find((child) => child.type === "table_row")!.children!;
    expect(textOf(cells[0]!)).toBe("one|two");
    expect(cells[1]!.children![0]!.type).toBe("table");
    expect(tablesIn(d.blocks)).toHaveLength(2);
  });

  test("a table with no cells is dropped", () => {
    expect(readHtml("<table></table><table><tr></tr></table><p>after</p>").blocks.map((b) => b.type)).toEqual(["paragraph"]);
  });
});

describe("worst-case tables read within budget", () => {
  test("300 KB of cells is too_large, found without building them", () => {
    const html = `<table>${`<tr>${"<td>x</td>".repeat(100)}</tr>`.repeat(330)}</table>`;
    expect(html.length).toBeGreaterThan(300_000);
    const { result, ms } = timed(() => fromHTML(html, spec, { maxLength: 1_000_000 }));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test("a table under the cell limit reads", () => {
    const html = `<table>${`<tr>${"<td>x</td>".repeat(100)}</tr>`.repeat(30)}</table>`;
    const { result, ms } = timed(() => fromHTML(html, spec));
    expect(ms).toBeLessThan(budget);
    const d = unwrap(result);
    expect(describeTable(d.blocks[0]!).rows).toHaveLength(30);
  });

  test("Markdown rows past the cell limit are too_large", () => {
    // 101 rows of 200 cells.
    const markdown = `${"|a".repeat(200)}|\n${"|-".repeat(200)}|\n${`${"|a".repeat(200)}|\n`.repeat(100)}`;
    const { result, ms } = timed(() => fromMarkdown(markdown, spec, { maxLength: 1_000_000 }));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test("more than 1000 columns are too_large, in both formats", () => {
    const markdown = `|${"a|".repeat(1001)}\n|${"-|".repeat(1001)}\n|${"b|".repeat(1001)}\n`;
    const html = `<table><tr>${"<td>a</td>".repeat(1001)}</tr></table>`;
    const markdownRead = timed(() => fromMarkdown(markdown, spec));
    const htmlRead = timed(() => fromHTML(html, spec));
    expect(Math.max(markdownRead.ms, htmlRead.ms)).toBeLessThan(budget);
    expect(markdownRead.result).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(htmlRead.result).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test("rows of cells with a colspan and rowspan of a billion are too_large after a few rows, not allocated", () => {
    const html = `<table>${`<tr><td colspan="999999999" rowspan="999999999">x</td></tr>`.repeat(200)}</table>`;
    const { result, ms } = timed(() => fromHTML(html, spec));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test("Markdown rows past the cell limit are the table reader's too_large when the work limit is lifted", () => {
    const markdown = `${"|a".repeat(200)}|\n${"|-".repeat(200)}|\n${`${"|a".repeat(200)}|\n`.repeat(100)}`;
    const result = fromMarkdown(markdown, spec, { maxLength: 1_000_000, maxWork: Number.POSITIVE_INFINITY });
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(result.ok ? "" : JSON.stringify(result.error.details ?? {})).not.toContain("maxWork");
  });

  test("250 KB of small padded tables is too_large in HTML: the cells of all tables count together", () => {
    // Each table is 400 bytes and pads to 20 rows of 1000 cells.
    const table = `<table><tr><td colspan="1000">x</td></tr>${"<tr><td>y</td></tr>".repeat(19)}</table>`;
    const html = table.repeat(Math.ceil(250_000 / table.length));
    expect(html.length).toBeGreaterThan(250_000);
    const { result, ms } = timed(() => fromHTML(html, spec, { maxLength: 1_000_000 }));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test("250 KB of small padded tables is too_large in Markdown, as raw HTML tables", () => {
    const raw = `<table><tr><td colspan="1000">x</td></tr>${"<tr><td>y</td></tr>".repeat(19)}</table>`;
    const markdown = Array.from({ length: Math.ceil(250_000 / raw.length) }, () => raw).join("\n\n");
    expect(markdown.length).toBeGreaterThan(250_000);
    const { result, ms } = timed(() => fromMarkdown(markdown, spec, { maxLength: 1_000_000 }));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test("250 KB of small padded tables as raw HTML in Markdown is the table budget's too_large when the work limit is lifted", () => {
    const raw = `<table><tr><td colspan="1000">x</td></tr>${"<tr><td>y</td></tr>".repeat(19)}</table>`;
    const markdown = Array.from({ length: Math.ceil(250_000 / raw.length) }, () => raw).join("\n\n");
    const result = fromMarkdown(markdown, spec, { maxLength: 1_000_000, maxWork: Number.POSITIVE_INFINITY });
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(result.ok ? "" : JSON.stringify(result.error.details ?? {})).not.toContain("maxWork");
  });

  test("many small padded pipe tables are too_large in Markdown when the work limit is lifted: their cells count together", () => {
    const pipe = `${"|a".repeat(1000)}|\n${"|-".repeat(1000)}|\n${"|b|\n".repeat(19)}`;
    const markdown = Array.from({ length: 10 }, () => pipe).join("\n");
    const result = fromMarkdown(markdown, spec, { maxLength: 1_000_000, maxWork: Number.POSITIVE_INFINITY });
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(result.ok ? "" : JSON.stringify(result.error.details ?? {})).not.toContain("maxWork");
  });

  test("many small padded pipe tables are too_large in Markdown: their cells count together", () => {
    // Each table is 4 KB of header and 19 short rows, and pads to 20,000 cells. Ten are enough to pass the total.
    const pipe = `${"|a".repeat(1000)}|\n${"|-".repeat(1000)}|\n${"|b|\n".repeat(19)}`;
    const markdown = Array.from({ length: 10 }, () => pipe).join("\n");
    const { result, ms } = timed(() => fromMarkdown(markdown, spec, { maxLength: 1_000_000 }));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test("many small tables under the total limit read", () => {
    const html = "<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>".repeat(500);
    const { result, ms } = timed(() => fromHTML(html, spec));
    expect(ms).toBeLessThan(budget);
    expect(unwrap(result).blocks).toHaveLength(500);
  });

  test("one long row and many short ones is too_large once padded", () => {
    const html = `<table><tr>${"<td>x</td>".repeat(1000)}</tr>${"<tr><td>y</td></tr>".repeat(300)}</table>`;
    const { result, ms } = timed(() => fromHTML(html, spec));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test("tables nested in cells: 16 deep read, 17 and more are too_deep, in HTML and in the fallback syntax", () => {
    const nested = (n: number): string => `${"<table><tr><td>".repeat(n)}x${"</td></tr></table>".repeat(n)}`;
    expect(fromHTML(nested(16), spec).ok).toBe(true);
    const open = "<!-- block:table -->\n<!-- block:table_row -->\n<!-- block:table_cell -->\n";
    const close = "<!-- /block:table_cell -->\n<!-- /block:table_row -->\n<!-- /block:table -->\n";
    const markdown = (n: number): string => `${open.repeat(n)}x\n${close.repeat(n)}`;
    for (const n of [17, 100, 5000]) {
      const html = timed(() => fromHTML(nested(n), spec));
      expect(html.ms).toBeLessThan(budget);
      expect(html.result).toMatchObject({ ok: false, error: { code: "too_deep" } });
    }
    for (const n of [17, 100]) {
      const fallback = timed(() => fromMarkdown(markdown(n), spec));
      expect(fallback.ms).toBeLessThan(budget);
      expect(fallback.result).toMatchObject({ ok: false, error: { code: "too_deep" } });
    }
  });

  test("spans in HTML written by toHTML are read as numbers, without a grid", () => {
    const html = toHTML(doc(features["colspan and rowspan"]!())).replace('colspan="2"', 'colspan="999999999999"');
    const { result, ms } = timed(() => fromHTML(html, spec));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
  });
});
