import { describe, expect, it } from "vitest";
import { defaultSchema, isTextRun, tableGrid, validateDoc, type Block, type Doc } from "@molat/engine";
import { exportDocx, importDocx } from "../src/index.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { buildDocx, code, codeBlock, doc, li, p, pngBytes, quote, text, ul, unzipText, withoutIds } from "./kit.ts";

let counter = 0;
const nextId = () => `t${++counter}`;

interface CellSpec {
  readonly column: number;
  readonly blocks?: Block[];
  readonly colspan?: number;
  readonly rowspan?: number;
}
interface RowSpec {
  readonly header?: boolean;
  readonly cells: CellSpec[];
}

/** An anchored table: one table_column per entry of `widths`, cells placed by column index. */
function table(widths: (number | null)[], rows: RowSpec[], caption?: string): Block {
  const columns: Block[] = widths.map((width) => ({ id: nextId(), type: "table_column", attrs: { width, header: false, align: null } }));
  const children: Block[] = [];
  if (caption) children.push({ id: nextId(), type: "table_caption", content: [{ text: caption }] });
  children.push(...columns);
  for (const row of rows) {
    children.push({
      id: nextId(),
      type: "table_row",
      attrs: { header: row.header === true },
      children: row.cells.map((cell) => ({
        id: nextId(),
        type: "table_cell",
        attrs: { column: columns[cell.column]!.id, colspan: cell.colspan ?? 1, rowspan: cell.rowspan ?? 1 },
        children: cell.blocks ?? [p()],
      })),
    });
  }
  return { id: nextId(), type: "table", children };
}

const cell = (column: number, value: string, extra: { colspan?: number; rowspan?: number } = {}): CellSpec => ({ column, blocks: [p(text(value))], ...extra });

async function roundTrip(input: Doc): Promise<Doc> {
  return importDocx(await exportDocx(input));
}

async function documentXml(input: Doc): Promise<string> {
  return unzipText(await exportDocx(input))["word/document.xml"]!;
}

/** Every table in the document is valid for the schema and has a grid with no gap, overlap or orphan. */
function expectWellFormed(imported: Doc): void {
  expect(validateDoc(imported, defaultSchema)).toEqual({ ok: true });
  const visit = (blocks: readonly Block[]) => {
    for (const block of blocks) {
      if (block.type === "table") {
        const grid = tableGrid(block);
        expect(grid.ok).toBe(true);
        if (grid.ok) expect(grid.value.problems).toEqual([]);
        if (grid.ok) expect(grid.value.isAnchored).toBe(true);
      }
      if (block.children) visit(block.children);
    }
  };
  visit(imported.blocks);
}

describe("DOCX tables: export", () => {
  it("writes column widths, spans, vertical merges and header rows", async () => {
    const input = doc(
      table(
        [100, 200, 300],
        [
          { header: true, cells: [cell(0, "H1"), cell(1, "H2", { colspan: 2 })] },
          { cells: [cell(0, "tall", { rowspan: 2 }), cell(1, "B"), cell(2, "C")] },
          { cells: [cell(1, "D"), cell(2, "E")] },
        ],
        "Quarterly figures",
      ),
      p(text("after")),
    );
    const xml = await documentXml(input);
    expect(xml).toContain('<w:tblGrid><w:gridCol w:w="1500"/><w:gridCol w:w="3000"/><w:gridCol w:w="4500"/></w:tblGrid>');
    expect(xml).toContain('<w:gridSpan w:val="2"/>');
    expect(xml).toContain('<w:vMerge w:val="restart"/>');
    expect(xml).toContain("<w:vMerge/>");
    expect(xml).toContain("<w:trPr><w:tblHeader/></w:trPr>");
    expect(xml.match(/<w:tblHeader\/>/g)).toHaveLength(1);
    // The caption is a Caption paragraph right before the table.
    expect(xml).toMatch(/<w:p><w:pPr><w:pStyle w:val="Caption"\/><\/w:pPr><w:r><w:t xml:space="preserve">Quarterly figures<\/w:t><\/w:r><\/w:p><w:tbl>/);
    // Every row spans the three grid columns: 2 + 1 slots in the header row, and the merged cell continues in the last row.
    expect(xml.match(/<w:tr>/g)).toHaveLength(3);
    expect(xml.match(/<w:tc>/g)).toHaveLength(2 + 3 + 3);
  });

  it("gives columns without a width an equal share of the text width", async () => {
    const xml = await documentXml(doc(table([null, 120], [{ cells: [cell(0, "a"), cell(1, "b")] }]), p()));
    expect(xml).toContain('<w:tblGrid><w:gridCol w:w="7560"/><w:gridCol w:w="1800"/></w:tblGrid>');
  });

  it("ends the body, and separates tables, with a paragraph", async () => {
    const one = table([100], [{ cells: [cell(0, "x")] }]);
    expect(await documentXml(doc(one))).toMatch(/<\/w:tbl><w:p\/><w:sectPr/);
    const xml = await documentXml(doc(one, table([100], [{ cells: [cell(0, "y")] }]), p()));
    expect(xml).toContain("</w:tbl><w:p/><w:tbl>");
  });

  it("ends a cell, and the body, with a paragraph when a blockquote in it ends in a table (#478)", async () => {
    const inner = table([100], [{ cells: [cell(0, "inner")] }]);
    const input = doc(table([200], [{ cells: [{ column: 0, blocks: [quote(inner)] }] }]), quote(table([100], [{ cells: [cell(0, "last")] }])));
    const xml = await documentXml(input);
    expect(xml).toContain("</w:tbl></w:sdtContent></w:sdt><w:p/></w:tc>");
    expect(xml).toMatch(/<\/w:tbl><\/w:sdtContent><\/w:sdt><w:p\/><w:sectPr/);
    expectWellFormed(await roundTrip(input));
  });

  it("ends a cell that holds a table with a paragraph", async () => {
    const inner = table([100], [{ cells: [cell(0, "inner")] }]);
    const xml = await documentXml(doc(table([200], [{ cells: [{ column: 0, blocks: [inner] }] }]), p()));
    expect(xml).toContain("</w:tbl><w:p/></w:tc>");
  });

  it("writes a table written before columns existed, reading its cells by position", async () => {
    const positional: Block = {
      id: nextId(),
      type: "table",
      children: [
        {
          id: nextId(),
          type: "table_row",
          children: [
            { id: nextId(), type: "table_cell", attrs: { colspan: 2 }, children: [p(text("wide"))] },
            { id: nextId(), type: "table_cell", children: [p(text("c"))] },
          ],
        },
        { id: nextId(), type: "table_row", children: ["1", "2", "3"].map((value) => ({ id: nextId(), type: "table_cell", children: [p(text(value))] })) },
      ],
    };
    const back = await roundTrip(doc(positional, p()));
    expectWellFormed(back);
    const imported = back.blocks[0]!;
    expect(imported.children!.filter((child) => child.type === "table_column")).toHaveLength(3);
    expect(imported.children!.filter((child) => child.type === "table_row").map((row) => row.children!.map((c) => c.attrs?.colspan))).toEqual([[2, 1], [1, 1, 1]]);
  });
});

describe("DOCX tables: round trip (doc → docx → doc)", () => {
  it("keeps column widths", async () => {
    const input = doc(table([90, 180, 45], [{ cells: [cell(0, "a"), cell(1, "b"), cell(2, "c")] }]), p());
    const back = await roundTrip(input);
    expect(withoutIds(back)).toEqual(withoutIds(input));
    expectWellFormed(back);
  });

  it("turns a column without a width into the width it was written with", async () => {
    const back = await roundTrip(doc(table([null, 120], [{ cells: [cell(0, "a"), cell(1, "b")] }]), p()));
    const widths = back.blocks[0]!.children!.filter((child) => child.type === "table_column").map((column) => column.attrs?.width);
    expect(widths).toEqual([504, 120]);
  });

  it("keeps colspan", async () => {
    const input = doc(table([100, 100, 100], [{ cells: [cell(0, "wide", { colspan: 2 }), cell(2, "c")] }, { cells: [cell(0, "a"), cell(1, "b"), cell(2, "c")] }]), p());
    const back = await roundTrip(input);
    expect(withoutIds(back)).toEqual(withoutIds(input));
    expectWellFormed(back);
  });

  it("keeps rowspan, and a cell with both spans", async () => {
    const input = doc(
      table(
        [100, 100, 100],
        [
          { cells: [cell(0, "block", { colspan: 2, rowspan: 2 }), cell(2, "B")] },
          { cells: [cell(2, "C")] },
          { cells: [cell(0, "D"), cell(1, "E"), cell(2, "F", { rowspan: 1 })] },
        ],
      ),
      p(),
    );
    const back = await roundTrip(input);
    expect(withoutIds(back)).toEqual(withoutIds(input));
    expectWellFormed(back);
  });

  it("keeps two vertically merged cells side by side apart", async () => {
    const input = doc(
      table(
        [100, 100, 100],
        [
          { cells: [cell(0, "a", { rowspan: 2 }), cell(1, "b", { rowspan: 3 }), cell(2, "z")] },
          { cells: [cell(2, "y")] },
          { cells: [cell(0, "c"), cell(2, "w")] },
        ],
      ),
      p(),
    );
    const back = await roundTrip(input);
    expect(withoutIds(back)).toEqual(withoutIds(input));
    expectWellFormed(back);
  });

  it("keeps header rows and the caption", async () => {
    const input = doc(
      table(
        [100, 100],
        [
          { header: true, cells: [cell(0, "Name"), cell(1, "Qty")] },
          { header: true, cells: [cell(0, "(unit)", { colspan: 2 })] },
          { cells: [cell(0, "apple"), cell(1, "3")] },
        ],
        "Fruit",
      ),
      p(text("after")),
    );
    const back = await roundTrip(input);
    expect(withoutIds(back)).toEqual(withoutIds(input));
    expectWellFormed(back);
  });

  it("keeps formatted text, lists and a nested table in cells", async () => {
    const inner = table([80, 80], [{ header: true, cells: [cell(0, "x"), cell(1, "y")] }, { cells: [cell(0, "1"), cell(1, "2")] }], "Inner");
    const input = doc(
      p(text("before")),
      table(
        [200, 300],
        [
          {
            cells: [
              { column: 0, blocks: [p(text("bold", { type: "bold" }), text(" and "), text("code", code))] },
              { column: 1, blocks: [p(text("intro")), ul(li(p(text("one"))), li(p(text("two")))), inner, p(text("outro"))] },
            ],
          },
          { cells: [cell(0, "plain"), { column: 1, blocks: [codeBlock("let x = 1;", "ts"), p()] }] },
        ],
      ),
      p(text("after")),
    );
    const back = await roundTrip(input);
    expect(withoutIds(back)).toEqual(withoutIds(input));
    expectWellFormed(back);
  });

  it("is stable: exporting the imported document gives the same bytes", async () => {
    const input = doc(table([100, 100], [{ header: true, cells: [cell(0, "a"), cell(1, "b", { rowspan: 2 })] }, { cells: [cell(0, "c")] }], "Cap"), p());
    const first = await exportDocx(input);
    const second = await exportDocx(await importDocx(first));
    expect(second).toEqual(first);
  });
});

const tc = (value: string, props = "") => `<w:tc>${props ? `<w:tcPr>${props}</w:tcPr>` : ""}<w:p><w:r><w:t>${value}</w:t></w:r></w:p></w:tc>`;
const tr = (cells: string, props = "") => `<w:tr>${props ? `<w:trPr>${props}</w:trPr>` : ""}${cells}</w:tr>`;
const tbl = (grid: number[], rows: string) => `<w:tbl><w:tblGrid>${grid.map((width) => `<w:gridCol w:w="${width}"/>`).join("")}</w:tblGrid>${rows}</w:tbl>`;

async function importBody(body: string, styles?: string): Promise<Doc> {
  return importDocx(buildDocx({ body: body + "<w:p/>", ...(styles ? { styles } : {}) }));
}

function shape(table: Block): { rows: { header: unknown; cells: [string | undefined, unknown, unknown][] }[] } {
  const rows = table.children!.filter((child) => child.type === "table_row");
  return {
    rows: rows.map((row) => ({
      header: row.attrs?.header,
      cells: row.children!.map((c): [string | undefined, unknown, unknown] => [
        (c.children![0]!.content ?? []).map((inline) => (isTextRun(inline) ? inline.text : "")).join("") || undefined,
        c.attrs?.colspan,
        c.attrs?.rowspan,
      ]),
    })),
  };
}

describe("DOCX tables: import", () => {
  it("reads gridSpan, vMerge runs and tblHeader the way Word writes them", async () => {
    const back = await importBody(
      tbl(
        [3000, 3000, 3000],
        tr(tc("H", "<w:gridSpan w:val=\"3\"/>"), "<w:tblHeader/>") +
          tr(tc("a", "<w:vMerge w:val=\"restart\"/>") + tc("b") + tc("c")) +
          tr(tc("", "<w:vMerge/>") + tc("d", "<w:gridSpan w:val=\"2\"/>")) +
          tr(tc("", "<w:vMerge/>") + tc("e") + tc("f")),
      ),
    );
    expectWellFormed(back);
    expect(shape(back.blocks[0]!)).toEqual({
      rows: [
        { header: true, cells: [["H", 3, 1]] },
        { header: false, cells: [["a", 1, 3], ["b", 1, 1], ["c", 1, 1]] },
        { header: false, cells: [["d", 2, 1]] },
        { header: false, cells: [["e", 1, 1], ["f", 1, 1]] },
      ],
    });
  });

  it("reads a Caption paragraph before a table as its caption, and a Caption elsewhere as a paragraph", async () => {
    const styles = `<w:style w:type="paragraph" w:styleId="Beschriftung"><w:name w:val="caption"/></w:style>`;
    const caption = (value: string) => `<w:p><w:pPr><w:pStyle w:val="Beschriftung"/></w:pPr><w:bookmarkStart w:id="1" w:name="x"/><w:r><w:t>${value}</w:t></w:r></w:p>`;
    const back = await importBody(caption("Table 1") + `<w:bookmarkEnd w:id="1"/>` + tbl([1000], tr(tc("a"))) + caption("loose"), styles);
    expect(back.blocks.map((block) => block.type)).toEqual(["table", "paragraph", "paragraph"]);
    expect(back.blocks[0]!.children![0]).toMatchObject({ type: "table_caption", content: [{ text: "Table 1" }] });
    expect(back.blocks[1]).toMatchObject({ content: [{ text: "loose" }] });
  });

  it("keeps a Caption paragraph as a paragraph when the table after it has no rows (#478)", async () => {
    const styles = `<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/></w:style>`;
    const back = await importBody(`<w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr><w:r><w:t>Table 1</w:t></w:r></w:p><w:tbl><w:tblGrid><w:gridCol w:w="1000"/></w:tblGrid></w:tbl>`, styles);
    expect(withoutIds(back)).toEqual([
      { type: "paragraph", content: [{ text: "Table 1" }] },
      { type: "paragraph", content: [] },
    ]);
  });

  it("keeps the picture of a Caption paragraph before a table, reading the paragraph as content (#478)", async () => {
    const styles = `<w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/></w:style>`;
    const picture = `<w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="1" name="Logo"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
    const body = `<w:p><w:pPr><w:pStyle w:val="Caption"/></w:pPr><w:r><w:t xml:space="preserve">Logo </w:t></w:r>${picture}</w:p>${tbl([1000], tr(tc("a")))}<w:p/>`;
    const back = await importDocx(buildDocx({ body, styles, rels: { rIdImg: ["image", "media/image1.png"] }, media: { "word/media/image1.png": pngBytes } }));
    expect(back.blocks.map((block) => block.type)).toEqual(["paragraph", "image", "table", "paragraph"]);
    expect(back.blocks[2]!.children!.some((child) => child.type === "table_caption")).toBe(false);
  });

  it("makes ragged rows into a valid grid: empty cells fill short rows", async () => {
    const back = await importBody(tbl([1000, 1000, 1000], tr(tc("a") + tc("b")) + tr(tc("c", `<w:gridSpan w:val="2"/>`) + tc("d") + tc("extra"))));
    expectWellFormed(back);
    const grid = tableGrid(back.blocks[0]!);
    expect(grid.ok && grid.value.columnCount).toBe(4);
    expect(shape(back.blocks[0]!).rows.map((row) => row.cells.map((c) => c[0] ?? ""))).toEqual([["a", "b", "", ""], ["c", "d", "extra"]]);
  });

  it("reads a table with no grid from its widest row", async () => {
    const back = await importBody(`<w:tbl>${tr(tc("a") + tc("b") + tc("c"))}${tr(tc("d"))}</w:tbl>`);
    expectWellFormed(back);
    expect(back.blocks[0]!.children!.filter((child) => child.type === "table_column")).toHaveLength(3);
  });

  it("cuts back a vertical merge that does not line up with the cell above", async () => {
    const back = await importBody(
      tbl(
        [1000, 1000],
        tr(tc("a", `<w:gridSpan w:val="2"/><w:vMerge w:val="restart"/>`)) +
          tr(tc("", `<w:vMerge/>`) + tc("b", `<w:vMerge/>`)) +
          tr(tc("c", `<w:vMerge/>`) + tc("d")),
      ),
    );
    expectWellFormed(back);
    const rows = shape(back.blocks[0]!).rows;
    // The first merge does not continue into a row whose cell is narrower; the stray cells stand on their own.
    expect(rows[0]!.cells).toEqual([["a", 2, 1]]);
    expect(rows[1]!.cells.map((c) => c[0] ?? "")).toEqual(["", "b"]);
  });

  it("starts a merge with a continuation that has nothing above it, and removes the row it leaves empty", async () => {
    const back = await importBody(tbl([1000], tr(tc("x", "<w:vMerge/>")) + tr(tc("", "<w:vMerge/>")) + tr(tc("y"))));
    expectWellFormed(back);
    expect(shape(back.blocks[0]!).rows.map((row) => row.cells)).toEqual([[["x", 1, 1]], [["y", 1, 1]]]);
  });

  it("starts a row after the columns gridBefore skips", async () => {
    const back = await importBody(tbl([1000, 1000], tr(tc("a") + tc("b")) + tr(tc("c"), `<w:gridBefore w:val="1"/>`)));
    expectWellFormed(back);
    expect(shape(back.blocks[0]!).rows[1]!.cells.map((c) => c[0] ?? "")).toEqual(["", "c"]);
  });

  it("drops a table with no rows", async () => {
    const back = await importBody(`<w:tbl><w:tblGrid><w:gridCol w:w="1000"/></w:tblGrid></w:tbl>`);
    expect(back.blocks.map((block) => block.type)).toEqual(["paragraph"]);
  });

  it("puts a nested table in a cell", async () => {
    const back = await importBody(tbl([4000], tr(`<w:tc>${tbl([2000], tr(tc("inner")))}<w:p/></w:tc>`)));
    expectWellFormed(back);
    const outer = back.blocks[0]!;
    const cellBlocks = outer.children!.find((child) => child.type === "table_row")!.children![0]!.children!;
    expect(cellBlocks.map((block) => block.type)).toEqual(["table", "paragraph"]);
  });
});

/** Imports `body` once to warm up, then three times against the time budget (the fastest counts), and returns the last result. */
async function timedImport(body: string): Promise<Doc> {
  await importBody(body);
  const { ms, value: back } = await timeFastestAsync(() => importBody(body));
  expect(ms).toBeLessThan(timeBudgetMs());
  return back;
}

/** Like timedImport for a table that is refused with too_large. */
async function timedRefusal(body: string): Promise<void> {
  await expect(importBody(body)).rejects.toMatchObject({ code: "too_large" });
  const { ms } = await timeFastestAsync(() => expect(importBody(body)).rejects.toMatchObject({ code: "too_large" }));
  expect(ms).toBeLessThan(timeBudgetMs());
}

describe("DOCX tables: hostile input", () => {
  it("clips gridSpan values that are huge, negative or not numbers to the grid", async () => {
    const spans = ["2000000000", "99999999999999999999", "-5", "0", "abc", "1e9", "2.9"];
    const body = tbl([1000, 1000, 1000], spans.map((span) => tr(tc("a", `<w:gridSpan w:val="${span}"/>`) + tc("b"))).join(""));
    const back = await timedImport(body);
    expectWellFormed(back);
    // Huge spans stop at the last column of the grid; invalid ones count as 1.
    expect(shape(back.blocks[0]!).rows.map((row) => row.cells[0]![1])).toEqual([3, 3, 1, 1, 1, 3, 2]);
  });

  it("does not allocate for a span or a merge run far larger than the table", async () => {
    const huge = tbl([1000], tr(tc("a", `<w:gridSpan w:val="2000000000"/><w:vMerge w:val="restart"/>`)) + tr(tc("b")) + tr(tc("", `<w:gridSpan w:val="2000000000"/><w:vMerge/>`)));
    expectWellFormed(await timedImport(huge));
    // With no grid to stop at, a span reaches the widest table allowed.
    const noGrid = `<w:tbl>${tr(tc("a", `<w:gridSpan w:val="2000000000"/>`))}${tr(tc("b"))}</w:tbl>`;
    const back = await timedImport(noGrid);
    expectWellFormed(back);
    const grid = tableGrid(back.blocks[0]!);
    expect(grid.ok && grid.value.columnCount).toBe(100);
  });

  it("removes a row that is covered from above in every column", async () => {
    const back = await importBody(tbl([1000], tr(tc("a", `<w:vMerge w:val="restart"/>`)) + tr(tc("", `<w:vMerge/>`)) + tr(tc("", `<w:vMerge/>`)) + tr(tc("z"))));
    expectWellFormed(back);
    expect(shape(back.blocks[0]!).rows.map((row) => row.cells)).toEqual([[["a", 1, 1]], [["z", 1, 1]]]);
  });

  it("reads about 300 KB of cells in budget, as one valid table", async () => {
    const columns = 60;
    const rows = 270;
    const row = tr(Array.from({ length: columns }, () => `<w:tc><w:p/></w:tc>`).join(""));
    const body = tbl(Array.from({ length: columns }, () => 100), row.repeat(rows));
    expect(body.length).toBeGreaterThan(300_000);
    const back = await timedImport(body);
    expect(validateDoc(back, defaultSchema)).toEqual({ ok: true });
    const grid = tableGrid(back.blocks[0]!);
    expect(grid.ok && grid.value.problems).toEqual([]);
    expect(grid.ok && grid.value.cells).toHaveLength(columns * rows);
  });

  it("reads 5000 rows merged into one cell", async () => {
    const body = tbl([1000, 1000], tr(tc("top", `<w:vMerge w:val="restart"/>`) + tc("0")) + Array.from({ length: 4999 }, (_, index) => tr(tc("", `<w:vMerge/>`) + tc(String(index + 1)))).join(""));
    const back = await timedImport(body);
    expectWellFormed(back);
    const rows = shape(back.blocks[0]!).rows;
    expect(rows).toHaveLength(5000);
    expect(rows[0]!.cells).toEqual([["top", 1, 5000], ["0", 1, 1]]);
  });

  it("refuses a table with more than 100 columns, 10 000 rows or 100 000 cells with too_large", async () => {
    const wide = tbl(Array.from({ length: 101 }, () => 100), tr(tc("a")));
    await expect(importBody(wide)).rejects.toMatchObject({ code: "too_large" });
    const wideRow = `<w:tbl>${tr(tc("a").repeat(101))}</w:tbl>`;
    await expect(importBody(wideRow)).rejects.toMatchObject({ code: "too_large" });
    const skipped = `<w:tbl>${tr(tc("a"), `<w:gridBefore w:val="2000000000"/>`)}</w:tbl>`;
    await expect(importBody(skipped)).rejects.toMatchObject({ code: "too_large" });
    const tall = tbl([100], tr(tc("a")).repeat(10_001));
    await timedRefusal(tall);
    // 100 columns of short rows leave empty cells to fill, which count like any other cell.
    const sparse = tbl(Array.from({ length: 100 }, () => 100), tr(tc("a")).repeat(1100));
    await timedRefusal(sparse);
  });

  it("reads tables nested 60 levels deep as four levels of tables, in budget", async () => {
    let inner = tc("core");
    for (let level = 0; level < 60; level++) inner = `<w:tc>${tbl([1000], tr(inner))}<w:p/></w:tc>`;
    const body = tbl([1000], tr(inner));
    const back = await timedImport(body);
    expect(validateDoc(back, defaultSchema)).toEqual({ ok: true });
    let depth = 0;
    let current: Block | undefined = back.blocks[0];
    while (current?.type === "table") {
      depth++;
      const cellBlocks: readonly Block[] = current.children!.find((child) => child.type === "table_row")?.children?.[0]?.children ?? [];
      current = cellBlocks.find((block) => block.type === "table");
    }
    expect(depth).toBe(4);
    expect(JSON.stringify(back)).toContain("core");
  });

  it("refuses markup nested deeper than the XML reader allows with invalid_xml", async () => {
    let inner = tc("core");
    for (let level = 0; level < 120; level++) inner = `<w:tc>${tbl([1000], tr(inner))}<w:p/></w:tc>`;
    await expect(importBody(tbl([1000], tr(inner)))).rejects.toMatchObject({ code: "invalid_xml" });
  });

  it("reads a table among thousands of bookmarks in budget", async () => {
    const noise = `<w:bookmarkStart w:id="1" w:name="b"/><w:bookmarkEnd w:id="1"/>`.repeat(5000);
    expectWellFormed(await timedImport(noise + tbl([1000], tr(tc("a")))));
  });
});
