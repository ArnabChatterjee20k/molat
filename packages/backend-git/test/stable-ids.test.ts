import { blockHash, defaultSchemaSpec, tableGrid, type Block, type Doc } from "@molat/engine";
import { toMarkdown } from "@molat/format";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { readMarkdownFile } from "../src/markdown-file.ts";

const read = (text: string): Doc => readMarkdownFile(text, { schema: defaultSchemaSpec, maxLength: 8 * 1024 * 1024, maxWork: 100_000_000 }).doc;
const idsOf = (blocks: readonly Block[]): string[] => blocks.flatMap((block) => [block.id, ...idsOf(block.children ?? [])]);

describe("blocks a file has no ids for", () => {
  const file = "# Title\n\nSame\n\nSame\n\n---\n\n- one\n  - inner\n- two\n\n> quote\n\n| a | b |\n| - | - |\n| 1 | 2 |\n";

  test("get the same ids on every read, all different", () => {
    const ids = idsOf(read(file).blocks);
    expect(idsOf(read(file).blocks)).toEqual(ids);
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("keep them when another block is added, and a list also when an item is added at its end", () => {
    const [before, after] = [read(file), read(`New\n\n${file.replace("- two", "- two\n- three")}`)];
    const known = new Set(idsOf(after.blocks));
    for (const id of idsOf(before.blocks)) expect(known).toContain(id);
  });

  test("a table's cells still name its columns", () => {
    const table = read(file).blocks.at(-1)!;
    const columns = table.children!.filter(({ type }) => type === "table_column").map(({ id }) => id);
    const grid = tableGrid(table);
    expect(grid.ok && grid.value.problems).toEqual([]);
    for (const row of table.children!.filter(({ type }) => type === "table_row")) expect(row.children!.map(({ attrs }) => attrs!.column)).toEqual(columns);
  });

  test("ids in the file are kept, also one that a block without an id would get", () => {
    const [made] = idsOf(read("Same\n").blocks);
    const doc = read(`${toMarkdown({ blocks: [{ id: made!, type: "paragraph", content: [{ text: "Other" }] }] }, { ids: true })}\n\nSame\n`);
    expect(doc.blocks[0]!.id).toBe(made);
    expect(doc.blocks[1]!.id).not.toBe(made);
  });

  test("many equal blocks, and a file whose ids are the ones they would get", () => {
    const paragraph = (id: string): Block => ({ id, type: "paragraph", content: [{ text: "x" }] });
    const name = blockHash(paragraph(""));
    const guessed = Array.from({ length: 4_000 }, (_, n) => paragraph(blockHash({ id: "", type: "paragraph", attrs: { parent: "", name, count: n + 1 } })));
    const text = `${toMarkdown({ blocks: guessed }, { ids: true })}\n\n${"x\n\n".repeat(4_000)}`;
    const { ms, value } = timeFastest(() => read(text));
    expect(ms).toBeLessThan(timeBudgetMs());
    const ids = idsOf(value.blocks);
    expect(new Set(ids).size).toBe(8_000);
    expect(ids.slice(0, 4_000)).toEqual(guessed.map(({ id }) => id));
  });
});
