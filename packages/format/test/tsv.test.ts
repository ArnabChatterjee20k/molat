import { describe, expect, it } from "vitest";
import { defaultSchemaSpec, type Block, type Inline } from "@molat/engine";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromTSV, validateDoc } from "../src/index.ts";
import { unwrap } from "./docs.ts";

const textOf = (content: readonly Inline[] | undefined): string => (content ?? []).map((inline) => ("text" in inline ? inline.text : `<${inline.type}>`)).join("");

/** A table as its rows of cell texts, any other block as its text. */
function shapeOf(block: Block): string | string[][] {
  if (block.type !== "table") return textOf(block.content);
  return block.children!.filter((row) => row.type === "table_row").map((row) => row.children!.map((cell) => cell.children!.map((child) => textOf(child.content)).join("/")));
}

function read(text: string) {
  const doc = unwrap(fromTSV(text, defaultSchemaSpec));
  expect(validateDoc(doc, defaultSchemaSpec).ok).toBe(true);
  return doc.blocks.map(shapeOf);
}

describe("fromTSV", () => {
  it.each([
    ["two lines with a tab each", "a\tb\nc\td", [[["a", "b"], ["c", "d"]]]],
    ["a line break after the last row", "a\tb\r\nc\td\r\n", [[["a", "b"], ["c", "d"]]]],
    ["empty cells", "a\t\tc\n\tb\t", [[["a", "", "c"], ["", "b", ""]]]],
    ["a shorter row, padded", "a\tb\tc\nd\te\nf\tg\th", [[["a", "b", "c"], ["d", "e", ""], ["f", "g", "h"]]]],
    ["text around the table", "Totals\n\na\tb\nc\td\nas of May", ["Totals", "", [["a", "b"], ["c", "d"]], "as of May"]],
    ["two tables", "a\tb\nc\td\n\ne\tf\ng\th", [[["a", "b"], ["c", "d"]], "", [["e", "f"], ["g", "h"]]]],
  ])("reads %s", (_name, text, expected) => {
    expect(read(text)).toEqual(expected);
  });

  it.each([
    ["one line with tabs", "a\tb"],
    ["no two lines with the same number of tabs", "a\tb\nc\td\te"],
    ["tabbed lines that aren't neighbours", "a\tb\ntext\nc\td"],
    ["lines indented with tabs", "if (x) {\n\tone();\n\ttwo();\n}"],
    ["lines indented twice, with a comment", "\t\tone();\t// 1\n\t\ttwo();\t// 2"],
    ["no tabs", "a\nb"],
  ])("leaves %s as lines, tabs kept", (_name, text) => {
    expect(read(text)).toEqual(text.split("\n"));
  });

  it("reads a quoted cell's line breaks, tabs and quotes as part of the cell", () => {
    expect(read('Name\tNotes\nAnn\t"one\ntwo\t""2"""\nBo\tx')).toEqual([[["Name", "Notes"], ["Ann", 'one<hard_break>two\t"2"'], ["Bo", "x"]]]);
  });

  it("keeps quotes that belong to the text", () => {
    expect(read('"Yes"\t"no" she said\n"open\t""')).toEqual([[['"Yes"', '"no" she said'], ['"open', '""']]]);
    expect(read('"one\ntwo"\nthree')).toEqual(['"one', 'two"', "three"]);
  });

  it("refuses a table over the limits, and text over maxLength", () => {
    const error = (text: string, maxLength = 1_000_000) => {
      const result = fromTSV(text, defaultSchemaSpec, { maxLength });
      return result.ok ? "read" : result.error.code;
    };
    expect(error("a\tb\n".repeat(10_001))).toBe("too_large");
    expect(error(`${"\ta".repeat(1001)}\n`.repeat(2))).toBe("read");
    expect(error(`x${"\ta".repeat(1001)}\n`.repeat(2))).toBe("too_large");
    expect(error("a\n".repeat(20_000))).toBe("too_large");
    expect(error("a\tb\nc\td", 5)).toBe("too_large");
  });

  it.each([
    ["quotes that open and never close", '"a\t'.repeat(150_000)],
    ["quotes that open, on lines of their own", '"a\n'.repeat(150_000)],
    ["doubled quotes", '""\t'.repeat(150_000)],
    ["an open quote before doubled quotes", `"${'""\t"\n'.repeat(100_000)}`],
    ["quotes only", '"'.repeat(500_000)],
    ["tabs only", "\t".repeat(500_000)],
    ["line breaks only", "\n".repeat(500_000)],
    ["as many lines as it takes", `a\tb\na\tb\n${"\n".repeat(19_990)}`],
    // tsv-growth.test.ts reads as many as one read takes.
    ["many tables of two rows", "a\tb\na\tb\n\n".repeat(2_200)],
    ["a wide row over many short ones", `${"a\t".repeat(900)}\n${"b\tc\n".repeat(100_000)}`],
    ["a quoted cell of many lines", `a\t"${"x\n".repeat(150_000)}"\nb\tc`],
  ])("reads or refuses %s within the time budget", (_name, text) => {
    const { ms, value } = timeFastest(() => fromTSV(text, defaultSchemaSpec, { maxLength: 2_000_000 }));
    if (!value.ok) expect(value.error.code).toBe("too_large");
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
