// Tab-separated text, as spreadsheets and databases copy it, read into tables and the lines around them.
import type { Doc, Inline, Result, SchemaSpec } from "@molat/engine";
import { finishDrafts, ReadFailure, readDoc, type Draft, type ReadOptions } from "./draft.ts";
import { TableBudget, tableDraft, type SourceCell } from "./table.ts";

/** Most lines read; past it the read fails with `too_large`. More than one table or one paste can hold. */
export const maxTabbedLines = 50_000;

/** One line of the text, or several when a quoted cell holds line breaks. */
interface TabbedLine {
  /** The line as it was written. */
  readonly source: string;
  /** What its tabs separate; one cell when it has none. */
  readonly cells: readonly string[];
}

/**
 * Reads tab-separated text. Neighbouring lines with tabs become a table when at least two of them have
 * the same number of tabs; shorter ones get empty cells. Lines that all start with a tab are indented,
 * not a table. Every other line is a block of the schema's default type, tabs kept. A cell in quotes
 * holds its line breaks, tabs and doubled quotes, as spreadsheets write them. Linear in the text;
 * never throws, and fails with `too_large` past `maxLength`,
 * `maxTabbedLines` or a table's limits.
 */
export function fromTSV(text: string, schema: SchemaSpec, options: ReadOptions = {}): Result<Doc> {
  return readDoc(text, options, () => finishDrafts(readTabbedDrafts(text, schema.defaultBlock), schema, options));
}

function readTabbedDrafts(text: string, defaultBlock: string): Draft[] {
  const lines = tabbedLines(text.replace(/\r\n?/g, "\n"));
  const budget = new TableBudget();
  const drafts: Draft[] = [];
  let start = 0;
  while (start < lines.length) {
    let end = start;
    while (end < lines.length && lines[end]!.cells.length > 1) end++;
    const table = lines.slice(start, end);
    if (isTable(table)) {
      drafts.push(tableDraft(table.map((line) => ({ isHeader: false, cells: line.cells.map(sourceCell) })), [], undefined, budget)!);
      start = end;
      // The line break that ends the last row starts no line of its own.
      if (start === lines.length - 1 && lines[start]!.source === "") break;
      continue;
    }
    // At least one line, so a line without tabs is passed too.
    for (const line of lines.slice(start, Math.max(end, start + 1))) {
      for (const source of line.source.split("\n")) drafts.push({ type: defaultBlock, content: source ? [{ text: source }] : [] });
    }
    start = Math.max(end, start + 1);
  }
  return drafts;
}

function isTable(lines: readonly TabbedLine[]): boolean {
  const widths = new Set(lines.map((line) => line.cells.length));
  return widths.size < lines.length && lines.some((line) => line.cells[0]!.trim() !== "");
}

function sourceCell(value: string): SourceCell {
  const content: Inline[] = [];
  value.split("\n").forEach((line, i) => {
    if (i > 0) content.push({ type: "hard_break" });
    if (line) content.push({ text: line });
  });
  return { isHeaderCell: false, colspan: 1, rowspan: 1, children: [{ type: "paragraph", content }] };
}

function tabbedLines(text: string): TabbedLine[] {
  const lines: TabbedLine[] = [];
  const plainCell = /[^\t\n]*/y;
  let at = 0;
  let lineStart = 0;
  let cells: string[] = [];
  while (true) {
    const close = text[at] === '"' ? closingQuote(text, at) : -1;
    const quoted = close === -1 ? "" : text.slice(at + 1, close);
    // Quotes around anything else belong to the text: spreadsheets add them only where they are needed.
    if (/[\t\n"]/.test(quoted)) {
      cells.push(quoted.replaceAll('""', '"'));
      at = close + 1;
    } else {
      plainCell.lastIndex = at;
      const cell = plainCell.exec(text)![0];
      cells.push(cell);
      at += cell.length;
    }
    if (text[at] !== "\t") {
      if (lines.length >= maxTabbedLines) throw new ReadFailure({ code: "too_large", message: `The text has more than ${maxTabbedLines} lines.`, fix: "Read it in smaller parts." });
      lines.push({ source: text.slice(lineStart, at), cells });
      if (at >= text.length) return lines;
      lineStart = at + 1;
      cells = [];
    }
    at++;
  }
}

/** The quote that ends the cell opened at `open`, right before a tab, a line break or the end; -1 when there is none. */
function closingQuote(text: string, open: number): number {
  let at = text.indexOf('"', open + 1);
  while (at !== -1 && text[at + 1] === '"') at = text.indexOf('"', at + 2);
  if (at === -1) return -1;
  const next = text[at + 1];
  return next === undefined || next === "\t" || next === "\n" ? at : -1;
}
