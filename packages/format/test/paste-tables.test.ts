// Tables pasted from spreadsheets and other editors (#272). Each fixture in fixtures/paste/ is a
// hand-written, representative example of the HTML one app puts on the clipboard, built from that
// app's known markup (the comment at the top of each says which); none is a capture of real app
// output. Each must read into anchored, well-formed tables with the expected cells, spans, widths,
// text and marks.
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { defaultSchemaSpec, tableGrid, type Block, type Doc, type Inline } from "@molat/engine";
import { fromHTML, validateDoc } from "../src/index.ts";
import { unwrap } from "./docs.ts";
import { countingIds } from "./schema.ts";

const fixture = (name: string): string => readFileSync(new URL(`fixtures/paste/${name}`, import.meta.url), "utf8");

function read(name: string): Doc {
  const doc = unwrap(fromHTML(fixture(name), defaultSchemaSpec, { createId: countingIds() }));
  expect(validateDoc(doc, defaultSchemaSpec)).toEqual({ ok: true, value: doc });
  return doc;
}

function textOf(inlines: readonly Inline[] | undefined): string {
  return (inlines ?? []).map((inline) => ("text" in inline ? inline.text : `<${inline.type}>`)).join("");
}

/** A cell's text: its blocks' text joined by " / ", a nested table as "[table]". */
function cellText(cell: Block): string {
  return cell.children!.map((child) => (child.type === "table" ? "[table]" : textOf(child.content))).join(" / ");
}

interface TableShape {
  readonly caption: string | null;
  /** Per column: its width in pixels or "auto", then " header" for a header column. */
  readonly columns: readonly string[];
  /**
   * Per row: "H" for a header row (else ""), then each slot: the text of the cell starting there
   * ("th:" first for a header cell), "<" when a cell from the left covers it, "^" from above.
   */
  readonly rows: readonly (readonly string[])[];
}

/** The table as its reader sees it. Fails unless it is anchored and well-formed. */
function shapeOf(table: Block): TableShape {
  const result = tableGrid(table);
  if (!result.ok) throw new Error(result.error.message);
  const grid = result.value;
  expect(grid.problems).toEqual([]);
  expect(grid.isAnchored).toBe(true);
  expect(grid.columns.length).toBe(grid.columnCount);
  for (const cell of grid.cells) expect(cell.block.attrs?.column).toBe(grid.columns[cell.column]!.id);
  return {
    caption: grid.caption ? textOf(grid.caption.content) : null,
    columns: grid.columns.map((column) => `${column.attrs?.width ?? "auto"}${column.attrs?.header ? " header" : ""}`),
    rows: grid.rows.map((row, r) => [
      row.attrs?.header ? "H" : "",
      ...Array.from({ length: grid.columnCount }, (_, c) => {
        const cell = grid.cellAt(r, c)!;
        if (cell.row !== r) return "^";
        if (cell.column !== c) return "<";
        return `${cell.block.type === "table_header" ? "th:" : ""}${cellText(cell.block)}`;
      }),
    ]),
  };
}

function onlyTable(doc: Doc): Block {
  const tables = doc.blocks.filter((block) => block.type === "table");
  expect(tables).toHaveLength(1);
  return tables[0]!;
}

/** The first block in the cell at a slot. */
function firstBlockAt(table: Block, row: number, column: number): Block {
  const result = tableGrid(table);
  if (!result.ok) throw new Error(result.error.message);
  return result.value.cellAt(row, column)!.block.children![0]!;
}

const bold = [{ type: "bold" }];

describe("tables pasted from other apps (representative fixtures)", () => {
  test("Excel: <col> widths with span, mso-* styles, merged cells across and down, an empty and a &nbsp; cell", () => {
    const doc = read("excel-table.html");
    expect(doc.blocks.map((block) => block.type)).toEqual(["table"]);
    expect(shapeOf(onlyTable(doc))).toEqual({
      caption: null,
      columns: ["128", "96", "96"],
      rows: [
        ["", "Region", "Q1", "Q2"],
        ["", "North", "1200", "1,351"],
        ["", "South", "", "980"],
        ["", "Totals pending", "<", "<"],
        ["", "East & West", "700", ""],
        ["", "^", "640", "655"],
      ],
    });
  });

  test("Google Sheets: a <colgroup> of widths, data-sheets-* attributes, a line break and a link in a cell, merges", () => {
    const table = onlyTable(read("google-sheets-table.html"));
    expect(shapeOf(table)).toEqual({
      caption: null,
      columns: ["120", "100", "140"],
      rows: [
        ["", "Name", "Team", "Notes"],
        ["", "Ann", "Editor", "line one<hard_break>line two"],
        ["", "Bo", "^", ""],
        ["", "42", "Merged across", "<"],
      ],
    });
    expect(firstBlockAt(table, 3, 1).content).toEqual([{ text: "Merged across", marks: [{ type: "link", attrs: { href: "https://example.com/plan" } }] }]);
    // Sheets puts a cell's bold on the <td>.
    expect(firstBlockAt(table, 0, 0).content).toEqual([{ text: "Name", marks: bold }]);
    expect(firstBlockAt(table, 1, 0).content).toEqual([{ text: "Ann" }]);
  });

  test("bold set on a cell reaches all its text, unless the text or the cell takes it off", () => {
    const cells = [
      '<td style="font-weight:700"><p>a</p><p>b <i>c</i></p></td>',
      '<td style="font-weight:bold">d<span style="font-weight:normal">e</span></td>',
      '<td style="font-weight:normal">f</td>',
      "<td>g</td>",
    ];
    const contentsOf = (html: string) => {
      const table = unwrap(fromHTML(html, defaultSchemaSpec)).blocks[0]!;
      return table.children!.find((child) => child.type === "table_row")!.children!.map((cell) => cell.children!.map((child) => child.content));
    };
    const boldAndItalic = [{ type: "bold" }, { type: "italic" }];
    expect(contentsOf(`<table><tr>${cells.join("")}</tr></table>`)).toEqual([[[{ text: "a", marks: bold }], [{ text: "b ", marks: bold }, { text: "c", marks: boldAndItalic }]], [[{ text: "d", marks: bold }, { text: "e" }]], [[{ text: "f" }]], [[{ text: "g" }]]]);
    expect(contentsOf(`<b><table><tr>${cells.slice(2).join("")}</tr></table></b>`)).toEqual([[[{ text: "f" }]], [[{ text: "g", marks: bold }]]]);
  });

  test("Google Docs: the font-weight:normal wrapper, bold and italic spans, a <br>-only cell, two paragraphs, a nested table", () => {
    const table = onlyTable(read("google-docs-table.html"));
    expect(shapeOf(table)).toEqual({
      caption: null,
      columns: ["200", "200", "224"],
      rows: [
        ["", "Task", "Owner", "Status"],
        ["", "Write the spec", "Ann", ""],
        ["", "Review with the team / Second paragraph", "<", "[table]"],
      ],
    });
    expect(firstBlockAt(table, 0, 0).content).toEqual([{ text: "Task", marks: bold }]);
    expect(firstBlockAt(table, 1, 0).content).toEqual([{ text: "Write the spec" }]);
    expect(firstBlockAt(table, 1, 1).content).toEqual([{ text: "Ann", marks: [{ type: "italic" }] }]);
    expect(shapeOf(firstBlockAt(table, 2, 2))).toEqual({ caption: null, columns: ["100", "100"], rows: [["", "inner a", "inner b"]] });
  });

  test("Word: MsoTableGrid with mso-yfti-* rows, <o:p> placeholders, merges down and across; the caption paragraph stays before it", () => {
    const doc = read("word-table.html");
    expect(doc.blocks.map((block) => [block.type, textOf(block.content)])).toEqual([
      ["paragraph", "Table 1: Release checklist"],
      ["table", ""],
    ]);
    const table = onlyTable(doc);
    expect(shapeOf(table)).toEqual({
      caption: null,
      columns: ["auto", "auto", "auto"],
      rows: [
        ["", "Step", "Owner", "Done"],
        ["", "Freeze the branch", "Ann", ""],
        ["", "Tag the release", "^", "Yes"],
        ["", "Notes for everyone", "<", "<"],
      ],
    });
    expect(firstBlockAt(table, 0, 0).content).toEqual([{ text: "Step", marks: bold }]);
    expect(firstBlockAt(table, 1, 0).content).toEqual([{ text: "Freeze the " }, { text: "branch", marks: [{ type: "italic" }] }]);
  });

  test("Numbers (Cocoa HTML writer): class-styled cells, a <p> in each, a <br>-only cell, a merge across", () => {
    const table = onlyTable(read("numbers-table.html"));
    expect(shapeOf(table)).toEqual({
      caption: null,
      columns: ["auto", "auto", "auto"],
      rows: [
        ["", "Fruit", "Price", "Stock"],
        ["", "Apples", "1.20", "40"],
        ["", "Pears", "", "0"],
        ["", "Prices include tax", "<", "40"],
      ],
    });
    expect(firstBlockAt(table, 0, 1).content).toEqual([{ text: "Price", marks: bold }]);
  });

  test("LibreOffice Calc: <colgroup width> without <col>s gives the widths; sdval numbers, a merge down, empty cells", () => {
    const table = onlyTable(read("libreoffice-calc-table.html"));
    expect(shapeOf(table)).toEqual({
      caption: null,
      columns: ["140", "85", "85"],
      rows: [
        ["", "City", "Population", "Area"],
        ["", "Lyon", "522250", "47.87"],
        ["", "Nice", "", "71.92"],
        ["", "Grouped", "1", "2"],
        ["", "^", "3", ""],
      ],
    });
    expect(firstBlockAt(table, 0, 0).content).toEqual([{ text: "City", marks: bold }]);
  });
});

describe("column widths from a <colgroup>", () => {
  const widths = (html: string): unknown[] => {
    const doc = unwrap(fromHTML(html, defaultSchemaSpec, { createId: countingIds() }));
    return onlyTable(doc).children!.filter((child) => child.type === "table_column").map((column) => column.attrs?.width ?? null);
  };

  test("a <colgroup> without <col>s covers its span; with <col>s, the <col>s say", () => {
    expect(widths(`<table><colgroup width="50"></colgroup><colgroup span="2" width="70"></colgroup><tr><td>a</td><td>b</td><td>c</td><td>d</td></tr></table>`)).toEqual([50, 70, 70, null]);
    expect(widths(`<table><colgroup width="50"><col width="20"><col></colgroup><tr><td>a</td><td>b</td></tr></table>`)).toEqual([20, null]);
  });

  test("a huge span is capped by the table's own width", () => {
    expect(widths(`<table><colgroup span="999999999" width="40"></colgroup><tr><td>a</td><td>b</td></tr></table>`)).toEqual([40, 40]);
  });
});

test("code stays code in bold text and in a bold cell", () => {
  const runs = [{ text: "z ", marks: [{ type: "bold" }] }, { text: "c", marks: [{ type: "code" }] }, { text: " d", marks: [{ type: "bold" }] }];
  const contents = (html: string): unknown[] => {
    const found: unknown[] = [];
    const visit = (blocks: readonly Block[]): void => blocks.forEach((block) => (block.content ? found.push(block.content) : visit(block.children ?? [])));
    visit(unwrap(fromHTML(html, defaultSchemaSpec)).blocks);
    return found;
  };
  expect(contents('<table><tr><td style="font-weight:bold">z <code>c</code> d</td></tr></table>')).toEqual([runs]);
  expect(contents("<p><b>z <code>c</code> d</b></p>")).toEqual([runs]);
});
