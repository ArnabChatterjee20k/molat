import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import type { Block } from "@molat/engine";
import { defaultSchema, validateDoc } from "@molat/engine";
import { exportPdf, exportSlidesPdf } from "../src/index.ts";
import { createFontSet } from "../src/fonts/faces.ts";
import { layoutBlocks, type Fragment } from "../src/layout/blocks.ts";
import type { Paint } from "../src/layout/paint.ts";
import { paginate } from "../src/layout/pages.ts";
import { doc, p, text } from "./kit.ts";
import { readPdf } from "./read-pdf.ts";

let counter = 0;
const nextId = () => `t${++counter}`;

interface CellSpec {
  readonly column: number;
  readonly blocks: Block[];
  readonly colspan?: number;
  readonly rowspan?: number;
}
interface RowSpec {
  readonly header?: boolean;
  readonly cells: CellSpec[];
}

const cell = (column: number, value: string, extra: { colspan?: number; rowspan?: number } = {}): CellSpec => ({ column, blocks: [p(text(value))], ...extra });

/** An anchored table: one table_column per width (px), cells placed by column index. */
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
      children: row.cells.map((spec) => ({
        id: nextId(),
        type: "table_cell",
        attrs: { column: columns[spec.column]!.id, colspan: spec.colspan ?? 1, rowspan: spec.rowspan ?? 1 },
        children: spec.blocks,
      })),
    });
  }
  return { id: nextId(), type: "table", children };
}

const groups = 40;

/** A header row with a column spanning two, then `groups` pairs of rows whose first cell spans both rows of its pair. */
function salesTable(withHeader = true): Block {
  const rows: RowSpec[] = [];
  if (withHeader) rows.push({ header: true, cells: [cell(0, "Name"), cell(1, "Quarter totals", { colspan: 2 })] });
  for (let k = 1; k <= groups; k++) {
    rows.push({ cells: [cell(0, `[G${k}]`, { rowspan: 2 }), cell(1, `[${k}a1]`), cell(2, `[${k}a2]`)] });
    rows.push({ cells: [cell(1, `[${k}b1]`), cell(2, `[${k}b2]`)] });
  }
  return table([100, 150, 150], rows, withHeader ? "Sales by group" : undefined);
}

const column = { x: 54, width: 487, height: 734, fontSize: 11 };

function laidOut(blocks: Block[]): { fragments: Fragment[]; pages: ReturnType<typeof paginate> } {
  const { fragments } = layoutBlocks(blocks, { fonts: createFontSet(), images: new Map(), ...column });
  return { fragments, pages: paginate(fragments, column.height) };
}

const paintsOf = (fragment: Fragment): Paint[] => fragment.layers.flatMap((layer) => layer.paints);
const textPaints = (fragment: Fragment) => paintsOf(fragment).filter((paint): paint is Extract<Paint, { kind: "text" }> => paint.kind === "text");
const boxPaints = (fragment: Fragment) => paintsOf(fragment).filter((paint): paint is Extract<Paint, { kind: "box" }> => paint.kind === "box");
const round = (value: number) => Math.round(value * 100) / 100;

describe("PDF tables: a table with spans that breaks across pages", () => {
  it("is a valid table in the schema, so the test exercises what documents can hold", () => {
    expect(validateDoc(doc(salesTable(), p()), defaultSchema)).toEqual({ ok: true });
  });

  it("starts every page with the header row, and keeps each pair of merged rows on one page", async () => {
    const bytes = await exportPdf(doc(salesTable(), p(text("after the table"))));
    const pdf = await readPdf(bytes);
    expect(pdf.pageCount).toBeGreaterThanOrEqual(3);
    expect(pdf.pageCount).toBeLessThanOrEqual(4);
    pdf.pageTexts.forEach((page, index) => {
      expect(page, `page ${index + 1}`).toContain("Name");
      expect(page, `page ${index + 1}`).toContain("Quarter totals");
    });
    // The caption is written once, and the header text appears again at the top of each later page.
    expect(pdf.pageTexts.filter((page) => page.includes("Sales by group"))).toHaveLength(1);
    expect(pdf.pageTexts[0]).toContain("Sales by group");
    // Every cell is written once, and a merged cell shares its page with every row it covers.
    for (let k = 1; k <= groups; k++) {
      const pagesWith = (token: string) => pdf.pageTexts.map((page, index) => (page.includes(token) ? index : -1)).filter((index) => index >= 0);
      const home = pagesWith(`[G${k}]`);
      expect(home, `[G${k}]`).toHaveLength(1);
      for (const token of [`[${k}a1]`, `[${k}a2]`, `[${k}b1]`, `[${k}b2]`]) expect(pagesWith(token), token).toEqual(home);
    }
    expect(pdf.pageTexts[pdf.pageCount - 1]).toContain("after the table");
  });

  it("lays out columns, spans and borders, and repeats the header as the first thing on later pages", () => {
    const { fragments, pages } = laidOut([salesTable()]);
    expect(pages.length).toBeGreaterThanOrEqual(3);

    // Page 1: caption, header row, then rows. The header row is one fragment with a cell per column slot it covers.
    const [captionLine, header] = pages[0]!.map((item) => item.fragment);
    expect(textPaints(captionLine!).map((paint) => paint.text).join("").replace(/\s/g, "")).toBe("Salesbygroup");
    const headerTexts = textPaints(header!);
    // Columns are 100, 150 and 150 px wide, which is 75, 112.5 and 112.5 points; cell text starts half an em in.
    expect(round(headerTexts[0]!.x)).toBe(59.5);
    const spanned = headerTexts.filter((paint) => paint.x >= 129);
    expect(round(spanned[0]!.x)).toBe(134.5);
    expect(spanned.map((paint) => paint.text).join("").replace(/\s/g, "")).toBe("Quartertotals");
    // A border around each cell: the single column, then the cell that spans the other two.
    expect(boxPaints(header!).map((box) => [round(box.x), round(box.width)])).toEqual([
      [54, 75],
      [129, 225],
    ]);

    // A pair of rows joined by a vertical merge is one fragment twice the height of one row, with a cell as tall as both.
    const body = fragments.filter((fragment) => fragment.repeatedHeader !== undefined);
    expect(body).toHaveLength(groups);
    for (const fragment of body) expect(fragment.height).toBeCloseTo(2 * header!.height, 5);
    const merged = boxPaints(body[0]!).find((box) => round(box.x) === 54)!;
    expect(round(merged.height)).toBe(round(body[0]!.height));
    expect(round(merged.width)).toBe(75);

    // Every later page starts with a decoration-only copy of the header, then a body fragment.
    for (const page of pages.slice(1)) {
      const [copy, first] = page;
      expect(copy!.fragment.layers.every((layer) => layer.node === null)).toBe(true);
      expect(copy!.top).toBe(0);
      expect(textPaints(copy!.fragment).map((paint) => [paint.text, round(paint.x)])).toEqual(headerTexts.map((paint) => [paint.text, round(paint.x)]));
      expect(first!.fragment.repeatedHeader).toBeDefined();
      expect(round(first!.top)).toBe(round(header!.height));
    }
    // No page runs past the text area.
    for (const page of pages) {
      const last = page[page.length - 1]!;
      expect(last.top + last.fragment.height).toBeLessThanOrEqual(column.height + 0.01);
    }
  });

  it("does not repeat rows when the table has no header row", () => {
    const { pages } = laidOut([salesTable(false)]);
    expect(pages.length).toBeGreaterThanOrEqual(3);
    for (const page of pages) expect(page[0]!.fragment.layers.some((layer) => layer.node !== null)).toBe(true);
    expect(pages[1]!.every((item) => item.fragment.repeatedHeader === undefined)).toBe(true);
  });
});

describe("PDF tables: other layouts", () => {
  it("sets a table in a list item and a table in a cell", async () => {
    const inner = table([100, 100], [{ header: true, cells: [cell(0, "ix"), cell(1, "iy")] }, { cells: [cell(0, "i1"), cell(1, "i2")] }], "Inner caption");
    const outer = table([200, 200], [{ cells: [cell(0, "left"), { column: 1, blocks: [p(text("before")), inner, p(text("after"))] }] }]);
    const list: Block = { id: nextId(), type: "bullet_list", children: [{ id: nextId(), type: "list_item", children: [p(text("item")), outer] }] };
    const pdf = await readPdf(await exportPdf(doc(list)));
    expect(pdf.pageCount).toBe(1);
    for (const word of ["item", "left", "before", "Inner caption", "ix", "iy", "i1", "i2", "after"]) expect(pdf.text).toContain(word);
  });

  it("squeezes columns to a floor when there are more than a page holds", async () => {
    const columns = 60;
    const widths = Array.from({ length: columns }, () => 200);
    const rows: RowSpec[] = Array.from({ length: 30 }, (_, row) => ({ header: row === 0, cells: widths.map((_, c) => cell(c, `${row}-${c}`)) }));
    const bytes = await exportPdf(doc(table(widths, rows)));
    const pdf = await readPdf(bytes);
    expect(pdf.pageCount).toBeGreaterThanOrEqual(1);
  });

  it("writes a table with no columns or rows as nothing but its caption", async () => {
    const empty: Block = { id: nextId(), type: "table", children: [{ id: nextId(), type: "table_caption", content: [{ text: "Only a caption" }] }] };
    const pdf = await readPdf(await exportPdf(doc(empty, p(text("after")))));
    expect(pdf.text).toContain("Only a caption");
    expect(pdf.text).toContain("after");
  });
});

/** Paragraphs `<name>0.` to `<name>(count - 1).`, one line each. */
const numbered = (name: string, count: number): Block[] => Array.from({ length: count }, (_, index) => p(text(`${name}${index}.`)));

/** The words drawn on each page, in the order they are drawn, without repeated headers. */
const wordsOf = (pages: ReturnType<typeof paginate>): string[][] =>
  pages.map((page) =>
    page.flatMap(({ fragment }) =>
      fragment.layers
        .filter((layer) => layer.node !== null)
        .map((layer) => layer.paints.map((paint) => (paint.kind === "text" ? paint.text : "")).join("").trim())
        .filter((word) => word !== ""),
    ),
  );

function expectWithinPages(pages: ReturnType<typeof paginate>): void {
  for (const page of pages) {
    for (const { fragment, top } of page) {
      expect(top + fragment.height).toBeLessThanOrEqual(column.height + 0.01);
      for (const paint of textPaints(fragment)) expect(paint.baseline).toBeLessThanOrEqual(fragment.height);
    }
  }
}

describe("PDF tables: rows taller than a page (#871)", () => {
  it("go on over the next pages, below the header rows, and keep all their text", async () => {
    const blocks = [table([300], [{ header: true, cells: [cell(0, "Head")] }, { cells: [{ column: 0, blocks: numbered("P", 400) }] }, { cells: [cell(0, "next row")] }]), p(text("end"))];
    const { pages } = laidOut(blocks);
    expectWithinPages(pages);
    const pdf = await readPdf(await exportPdf(doc(...blocks)));
    expect(pdf.pageCount).toBe(pages.length);
    expect(pdf.pageCount).toBeGreaterThan(8);
    for (const page of pdf.pageTexts) expect(page).toContain("Head");
    for (let index = 0; index < 400; index++) expect(pdf.pageTexts.filter((page) => page.includes(`P${index}.`)), `P${index}`).toHaveLength(1);
    expect(pdf.pageTexts[pdf.pageCount - 1]).toMatch(/P399\.[^]*next row[^]*end/);
  });

  it("start in what is left of the page, and move on when not one line fits there", () => {
    const tall = table([300], [{ cells: [{ column: 0, blocks: numbered("P", 80) }] }]);
    const [first] = wordsOf(laidOut([p(text("before")), tall]).pages);
    expect(first!.slice(0, 2)).toEqual(["before", "P0."]);
    expect(first!.length).toBeGreaterThan(20);

    const line = laidOut([p(text("x"))]).fragments[0]!.height;
    const { fragments } = laidOut([tall]);
    const filler: Fragment = { height: column.height - line - 2, spaceBefore: 0, keepWithPrevious: false, layers: [], links: [], anchors: [], quoteBars: [] };
    expect(wordsOf(paginate([filler, ...fragments], column.height))[1]![0]).toBe("P0.");
  });

  it("continue every cell of the row from where it stopped, with borders to the end of the page", () => {
    const row = { cells: [{ column: 0, blocks: numbered("A", 90) }, { column: 1, blocks: numbered("B", 60) }, cell(2, "short")] };
    const { pages } = laidOut([table([100, 100, 100], [row])]);
    expectWithinPages(pages);
    expect(pages.length).toBe(3);
    const second = wordsOf(pages)[1]!;
    expect(second.filter((word) => word.startsWith("A")).length).toBeGreaterThan(20);
    expect(second.filter((word) => word.startsWith("B")).length).toBeGreaterThan(20);
    for (const page of pages) expect(boxPaints(page[0]!.fragment)).toHaveLength(3);
    expect(boxPaints(pages[0]![0]!.fragment).every((box) => round(box.height) === column.height)).toBe(true);
  });

  it("keep a list marker beside the first line, and a link target where the text is", () => {
    const tall = table([300], [{ cells: [{ column: 0, blocks: numbered("P", 80) }] }]);
    const list: Block = { id: nextId(), type: "ordered_list", children: [{ id: "item", type: "list_item", children: [tall] }] };
    const { pages } = laidOut([list]);
    expect(wordsOf(pages)[0]!.slice(0, 2)).toEqual(["1.", "P0."]);
    expect(wordsOf(pages).slice(1).flat()).not.toContain("1.");
    const anchors = pages.map((page) => page.flatMap((item) => item.fragment.anchors));
    expect(anchors[0]).toContain("item");
    expect(new Set(anchors.flat()).size).toBe(anchors.flat().length);
    const lastCellBlock = tall.children![1]!.children![0]!.children![79]!.id;
    expect(anchors[anchors.length - 1]).toContain(lastCellBlock);
  });

  it("draw a picture as tall as the page on a page of its own, without the header rows it has no room under", () => {
    const picture: Block = { id: nextId(), type: "image", attrs: { src: "", alt: "Tall picture", width: 300, height: 5_000 } };
    const { pages } = laidOut([table([600], [{ header: true, cells: [cell(0, "Head")] }, { cells: [{ column: 0, blocks: [p(text("above")), picture, p(text("below"))] }] }])]);
    expectWithinPages(pages);
    expect(wordsOf(pages).flat()).toEqual(["Head", "above", "Tall picture", "below"]);
  });

  it("keep all the text of a table inside a cell", () => {
    const inner = table([200], [{ cells: [{ column: 0, blocks: numbered("I", 100) }] }]);
    const { pages } = laidOut([table([300], [{ header: true, cells: [cell(0, "Head")] }, { cells: [{ column: 0, blocks: [p(text("before")), inner, p(text("after"))] }] }])]);
    expectWithinPages(pages);
    expect(wordsOf(pages).flat()).toEqual(["Head", "before", ...numbered("I", 100).map((block) => (block.content![0] as { text: string }).text), "after"]);
  });

  it("hold every word once, in order within its cell, whatever the spans and heights", () => {
    const heights = fc.integer({ min: 0, max: 130 });
    fc.assert(
      fc.property(fc.array(fc.record({ left: heights, right: heights, spans: fc.boolean() }), { minLength: 1, maxLength: 6 }), fc.integer({ min: 0, max: 50 }), fc.boolean(), (specs, before, hasHeader) => {
        const rows: RowSpec[] = hasHeader ? [{ header: true, cells: [cell(0, "H0"), cell(1, "H1")] }] : [];
        const cells: string[][] = [];
        const add = (columnIndex: number, count: number, rowspan = 1): CellSpec => {
          const blocks = numbered(`c${cells.length}n`, count);
          cells.push(blocks.map((block) => (block.content![0] as { text: string }).text));
          return { column: columnIndex, blocks: blocks.length > 0 ? blocks : [p()], rowspan };
        };
        for (const { left, right, spans } of specs) {
          rows.push({ cells: [add(0, left, spans ? 2 : 1), add(1, right)] });
          if (spans) rows.push({ cells: [add(1, Math.floor(right / 3))] });
        }
        const { pages } = laidOut([...numbered("before", before), table([150, 150], rows)]);
        expectWithinPages(pages);
        const words = wordsOf(pages).flat();
        for (const [index, expected] of cells.entries()) expect(words.filter((word) => word.startsWith(`c${index}n`))).toEqual(expected);
      }),
      { numRuns: Math.ceil(propertyRuns() / 10) },
    );
  }, 30_000);

  it("lay out the widest table with one very tall row in linear time", () => {
    const wide = (tall: Block[]): Block => table(Array.from({ length: 1_000 }, () => null), [{ header: true, cells: Array.from({ length: 1_000 }, (_, c) => cell(c, "h")) }, { cells: Array.from({ length: 1_000 }, (_, c) => (c === 0 ? { column: 0, blocks: tall } : cell(c, "x"))) }]);
    const blocks = [wide([p(text("word ".repeat(25_000)))])];
    laidOut(blocks);
    const { ms, value } = timeFastest(() => laidOut(blocks));
    expect(value.pages.length).toBeGreaterThan(300);
    const paints = value.pages.reduce((sum, page) => sum + page.reduce((count, item) => count + paintsOf(item.fragment).length, 0), 0);
    expect(paints).toBeLessThan(300_000);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("refuse a document whose narrow columns would take more pages than an export writes, in time", async () => {
    // The text is set smaller in a table this wide, so it takes more of it to fill the pages.
    const wide = table(Array.from({ length: 1_000 }, () => null), [{ cells: [{ column: 0, blocks: [p(text("word ".repeat(72_000)))] }] }]);
    let error: unknown;
    const run = () => {
      try {
        laidOut([wide]);
      } catch (thrown) {
        error = thrown;
      }
    };
    run();
    const { ms } = timeFastest(run);
    expect(error).toMatchObject({ name: "PdfExportError", code: "too_large" });
    expect(ms).toBeLessThan(timeBudgetMs());
    await expect(exportSlidesPdf(doc(wide))).rejects.toMatchObject({ name: "PdfExportError", code: "too_large" });
  });
});
