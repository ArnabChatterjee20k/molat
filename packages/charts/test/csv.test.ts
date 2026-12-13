import { describe, expect, it } from "vitest";
import { ChartError, DEFAULT_CSV_LIMITS, LARGE_CSV_LIMITS, type NumericColumn, readCsv, readCsvRows, sniffDelimiter, tableFromCells, writeCsv, writeCsvRows } from "../src/index.ts";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof ChartError) return error.code;
    throw error;
  }
  return "no error";
}

describe("CSV reader", () => {
  it("reads RFC 4180 quoting: separators, doubled quotes and line breaks inside quotes", () => {
    expect(readCsvRows('a,"b,c","say ""hi""","two\r\nlines"\r\n1,2,3,4\r\n')).toEqual([
      ["a", "b,c", 'say "hi"', "two\r\nlines"],
      ["1", "2", "3", "4"],
    ]);
  });

  it("drops a byte order mark, accepts LF, CRLF and lone CR, and skips blank lines", () => {
    expect(readCsvRows("﻿x,y\n1,2\r\n\r\n3,4\r5,6")).toEqual([["x", "y"], ["1", "2"], ["3", "4"], ["5", "6"]]);
  });

  it("keeps a row of empty cells and a trailing empty cell", () => {
    expect(readCsvRows('a,b\n,\n""\nx,')).toEqual([["a", "b"], ["", ""], [""], ["x", ""]]);
  });

  it("keeps text after a closing quote, as spreadsheets do", () => {
    expect(readCsvRows('"a"b,c')).toEqual([["ab", "c"]]);
  });

  it("sniffs comma, semicolon, tab and pipe, ignoring separators inside quotes", () => {
    expect(sniffDelimiter("a,b,c\n1,2,3")).toBe(",");
    expect(sniffDelimiter("a;b;c\n1,5;2,5;3")).toBe(";");
    expect(sniffDelimiter("a\tb\n1,000\t2,000")).toBe("\t");
    expect(sniffDelimiter("a|b\n1|2")).toBe("|");
    expect(sniffDelimiter('"x;y;z",b\n"1;2;3",4')).toBe(",");
    expect(sniffDelimiter("single column\nvalue")).toBe(",");
  });

  it("names columns from a header row, filling blanks and numbering duplicates", () => {
    const table = readCsv(",Sales,Sales,constructor\nNorth,1,2,x\n");
    expect(table.columns.map((column) => column.name)).toEqual(["Column 1", "Sales", "Sales (2)", "constructor"]);
    expect(table.rowCount).toBe(1);
  });

  it("detects a missing header from typed first cells", () => {
    const table = readCsv("1,2024-01-05\n2,2024-01-06\n");
    expect(table.rowCount).toBe(2);
    expect(table.columns.map((column) => [column.name, column.type])).toEqual([
      ["Column 1", "number"],
      ["Column 2", "date"],
    ]);
  });

  it("treats a row of years over number columns as a header", () => {
    const table = readCsv("Country,2022,2023\nFrance,1,2\nSpain,3,4\n");
    expect(table.columns.map((column) => column.name)).toEqual(["Country", "2022", "2023"]);
  });

  it("keeps the first row of headerless numbers that look like years", () => {
    expect(readCsv("2019\n2020\n2021\n").rowCount).toBe(3);
    expect(readCsv("Paris,1500,2300\nLyon,1200,1800\n").rowCount).toBe(2);
    expect(readCsv("Country,2019,2021,2023\nFR,1,2,3\n").columns.map((column) => column.name)).toEqual(["Country", "2019", "2021", "2023"]);
    expect(readCsv("Country,2023,2022\nFR,1,2\n").columns.map((column) => column.name)).toEqual(["Country", "2023", "2022"]);
    expect(readCsv(",2022,2023\nFR,1,2\nDE,3,4\n").columns.map((column) => column.name)).toEqual(["Column 1", "2022", "2023"]);
    // A year above a column of years is data.
    expect(readCsv("Toyota,1937\nHonda,1948\nNissan,1933\n").rowCount).toBe(3);
    expect(readCsv("Paris,2010,1950\nLyon,2005,1960\n").rowCount).toBe(2);
    // Duplicate names stay within the name limit once suffixed.
    const long = "n".repeat(200);
    const names = readCsv(`${long},${long},${long}\n1,2,3\n`).columns.map((column) => column.name);
    expect(new Set(names).size).toBe(3);
    for (const name of names) expect(name.length).toBeLessThanOrEqual(200);
    expect(readCsv("Country,2022,2023\nFR,1950,12\nDE,1999,30\n").columns.map((column) => column.name)).toEqual(["Country", "2022", "2023"]);
  });

  it("can be told whether there is a header", () => {
    expect(readCsv("a,b\nc,d", { header: false }).rowCount).toBe(2);
    expect(readCsv("1,2\n3,4", { header: true }).columns[0]!.name).toBe("1");
  });
});

describe("column types", () => {
  const column = (cells: string[], options = {}) => tableFromCells([["c"], ...cells.map((cell) => [cell])], { header: true, ...options }).columns[0]!;

  it("reads numbers with either decimal separator and grouped thousands", () => {
    expect(column(["1,234.5", "-2", "(3)", "1e3"]).values).toEqual([1234.5, -2, -3, 1000]);
    expect(column(["1.234,5", "2,25", "1 000"]).values).toEqual([1234.5, 2.25, 1000]);
    expect(column(["12'345.5"]).values).toEqual([12345.5]);
  });

  it("prefers the decimal comma for semicolon files when a column reads either way", () => {
    expect(readCsv("a;b\n1,5;x\n2,25;y").columns[0]!.values).toEqual([1.5, 2.25]);
    expect(readCsv("a,b\n\"1,500\",x\n\"2,250\",y").columns[0]!.values).toEqual([1500, 2250]);
  });

  it("reads percents and currency amounts with their unit", () => {
    expect(column(["12%", "3.5 %"])).toMatchObject({ type: "percent", values: [12, 3.5] });
    expect(column(["$1,200", "-$5", "$0.50"])).toMatchObject({ type: "currency", unit: "$", values: [1200, -5, 0.5] });
    expect(column(["12,50 €", "3 €"], { decimal: "," })).toMatchObject({ type: "currency", unit: "€", values: [12.5, 3] });
    expect(column(["$1", "€2"]).type).toBe("category");
    expect(column(["12%", "4"]).type).toBe("category");
  });

  it("reads ambiguous slash dates day first in semicolon files", () => {
    expect(readCsv("Day;Value\n01/02/2024;1\n01/03/2024;2").columns[0]!.values).toEqual([Date.UTC(2024, 1, 1), Date.UTC(2024, 2, 1)]);
    expect(readCsv("Day,Value\n01/02/2024,1\n01/03/2024,2").columns[0]!.values).toEqual([Date.UTC(2024, 0, 2), Date.UTC(2024, 0, 3)]);
  });

  it("reads ISO, slash and month-name dates as UTC", () => {
    const iso = column(["2024-03-01", "2024-03-01T12:30:00Z", "2024-03-01T12:30+02:00", "2024-03"]) as NumericColumn;
    expect(iso.type).toBe("date");
    expect(iso.values).toEqual([Date.UTC(2024, 2, 1), Date.UTC(2024, 2, 1, 12, 30), Date.UTC(2024, 2, 1, 10, 30), Date.UTC(2024, 2, 1)]);
    expect(column(["03/04/2024", "12/31/2024"]).values).toEqual([Date.UTC(2024, 2, 4), Date.UTC(2024, 11, 31)]);
    expect(column(["03/04/2024", "31/12/2024"]).values).toEqual([Date.UTC(2024, 3, 3), Date.UTC(2024, 11, 31)]);
    expect(column(["Jan 2024", "15 March 2024", "Mar 15, 2024"]).values).toEqual([Date.UTC(2024, 0, 1), Date.UTC(2024, 2, 15), Date.UTC(2024, 2, 15)]);
    expect(column(["2024-02-30"]).type).toBe("category");
  });

  it("reads missing values and spreadsheet error values as null without changing the column type", () => {
    expect(column(["1", "", "NA", "n/a", "-", "null", "3"]).values).toEqual([1, null, null, null, null, null, 3]);
    expect(column(["1", "#DIV/0!", "#VALUE!", "#REF!", "#NUM!", "#NAME?", "#NULL!", "#N/A", "2"]).values).toEqual([1, null, null, null, null, null, null, null, 2]);
    expect(column(["", ""]).type).toBe("category");
  });

  it("keeps formula-like cells as text and never evaluates them", () => {
    const table = readCsv('name,value\n=1+1,"=HYPERLINK(""http://example.com"")"\n+SUM(A1),@cmd\n');
    expect(table.columns[0]).toMatchObject({ type: "category", values: ["=1+1", "+SUM(A1)"] });
    expect(table.columns[1]!.values).toEqual(['=HYPERLINK("http://example.com")', "@cmd"]);
  });
});

describe("CSV writer", () => {
  it("quotes separators, quotes and line breaks, and writes CRLF", () => {
    expect(writeCsvRows([["a", "b,c", 'q"', "x\ny", "p|q"]])).toBe('a,"b,c","q""","x\ny","p|q"\r\n');
  });

  it("escapes cells a spreadsheet would run, and reads them back unchanged", () => {
    const cells = ["=1+1", "+cmd", "-2+3", "@SUM(A1)", "\tx", "'=x", "-5", "+3.5", "1e5", "'plain", "-"];
    const text = writeCsvRows([cells]);
    expect(text).toBe("'=1+1,'+cmd,'-2+3,'@SUM(A1),\"'\tx\",''=x,-5,+3.5,1e5,'plain,'-\r\n");
    expect(readCsvRows(text)).toEqual([cells]);
    // Fullwidth formula signs, which some spreadsheets fold to their ASCII forms.
    const wide = ["\uFF1D1+1", "\uFF0Bcmd", "\uFF0D2", "\uFF20x"];
    expect(writeCsvRows([wide])).toBe(`${wide.map((cell) => `'${cell}`).join(",")}\r\n`);
    expect(readCsvRows(writeCsvRows([wide]))).toEqual([wide]);
  });

  it("keeps interactive caps by default and raises them on request", () => {
    expect(DEFAULT_CSV_LIMITS).toMatchObject({ maxLength: 5_000_000, maxCells: 2_000_000 });
    const big = `v\n${`${"x".repeat(1_000)}\n`.repeat(5_100)}`;
    expect(codeOf(() => readCsv(big))).toBe("input_too_large");
    expect(readCsv(big, { limits: LARGE_CSV_LIMITS }).rowCount).toBe(5_100);
  });

  it("round-trips a semicolon file with decimal commas", () => {
    const table = readCsv("Preis;Menge\n0,125;3\n0,250;4\n");
    expect(table.columns[0]!.values).toEqual([0.125, 0.25]);
    expect(readCsv(writeCsv(table), { header: true })).toEqual(table);
    expect(readCsv(writeCsv(table, { delimiter: undefined }), { header: true })).toEqual(table);
    const dates = readCsv("d;n\n01/02/2023;1\n03/04/2023;2\n");
    expect(dates.columns[0]!.values).toEqual([Date.UTC(2023, 1, 1), Date.UTC(2023, 3, 3)]);
    expect(readCsv(writeCsv(dates), { header: true })).toEqual(dates);
    const single = tableFromCells([["a"], ["01/02/2023"], ["1.500"]], { header: true, preferredDecimal: "," });
    expect(readCsv(writeCsv(single), { header: true })).toEqual(single);
    expect(readCsv("sep=;\nN\n1,5\n").columns[0]!.values).toEqual([1.5]);
    expect(readCsvRows("sep=;\ra;b\r1;2\r")).toEqual([["a", "b"], ["1", "2"]]);
    expect(readCsv("N;V\n1.5;1\n", { decimal: "." }).decimal).toBeUndefined();
  });

  it("round-trips a table through writeCsv and readCsv", () => {
    const table = readCsv('Region,Sales,Note\nNorth,"1,200",=A1\nSouth,,"multi\nline"\n');
    const again = readCsv(writeCsv(table), { header: true });
    expect(again).toEqual(table);
  });
});

describe("CSV limits", () => {
  it("throws ChartError with a code for each limit", () => {
    expect(codeOf(() => readCsv("a\n".repeat(10), { limits: { maxLength: 5 } }))).toBe("input_too_large");
    expect(codeOf(() => readCsv("a\n".repeat(10), { limits: { maxRows: 5 } }))).toBe("too_many_rows");
    expect(codeOf(() => readCsv("a,b,c,d", { limits: { maxColumns: 3 } }))).toBe("too_many_columns");
    expect(codeOf(() => readCsv("a,b\nc,d\ne,f", { limits: { maxCells: 5 } }))).toBe("too_many_cells");
    // Short rows are padded to the widest one, so the cap counts the padded cells.
    expect(codeOf(() => readCsv(`${",".repeat(9)}\n${"1\n".repeat(10)}`, { limits: { maxCells: 50 } }))).toBe("too_many_cells");
    expect(codeOf(() => tableFromCells([Array.from({ length: 1_000 }, () => "a"), ...Array.from({ length: 20_000 }, () => ["1"])]))).toBe("too_many_cells");
    expect(codeOf(() => readCsv("abcdef", { limits: { maxCellLength: 5 } }))).toBe("cell_too_large");
    expect(codeOf(() => readCsv('"abc""def"', { limits: { maxCellLength: 5 } }))).toBe("cell_too_large");
    expect(codeOf(() => readCsv('a,"b\nc,d'))).toBe("unclosed_quote");
    expect(codeOf(() => readCsv(""))).toBe("empty_table");
    expect(codeOf(() => readCsv("\n\n\r\n"))).toBe("empty_table");
  });
});
