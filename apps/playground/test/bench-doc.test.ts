import { describe, expect, it } from "vitest";
import { createEditor, isTextRun, type Block } from "@molat/engine";
import { buildBenchDoc, buildManyBlocksDoc } from "../src/bench-doc.ts";

function visit(blocks: readonly Block[], each: (block: Block) => void): void {
  for (const block of blocks) {
    each(block);
    if (block.children) visit(block.children, each);
  }
}

describe("the benchmark document", () => {
  it("is the same every time", () => {
    expect(JSON.stringify(buildBenchDoc(3000).doc)).toBe(JSON.stringify(buildBenchDoc(3000).doc));
    expect(JSON.stringify(buildBenchDoc(3000, 2).doc)).not.toBe(JSON.stringify(buildBenchDoc(3000).doc));
  });

  it("reaches the target word count with a mix of blocks and marks, all of it valid for the default schema", () => {
    const built = buildBenchDoc(20_000);
    expect(built.wordCount).toBeGreaterThanOrEqual(20_000);
    const types = new Set<string>();
    const marks = new Set<string>();
    const ids = new Set<string>();
    let words = 0;
    visit(built.doc.blocks, (block) => {
      types.add(block.type);
      ids.add(block.id);
      for (const inline of block.content ?? []) {
        if (!isTextRun(inline)) continue;
        words += inline.text.split(" ").filter(Boolean).length;
        for (const mark of inline.marks ?? []) marks.add(mark.type);
      }
    });
    expect(words).toBe(built.wordCount);
    expect(ids.size).toBe(built.blockCount);
    for (const type of ["paragraph", "heading", "bullet_list", "ordered_list", "table"]) expect(types.has(type), type).toBe(true);
    expect([...marks].sort()).toEqual(["bold", "italic", "link"]);
    // Nested lists and table cells must survive the editor, not just the top-level count.
    const loaded = createEditor({ doc: built.doc }).doc;
    expect(loaded.blocks.length).toBe(built.doc.blocks.length);
    const countOf = (blocks: readonly Block[]) => {
      const counts = new Map<string, number>();
      visit(blocks, (block) => counts.set(block.type, (counts.get(block.type) ?? 0) + 1));
      return counts;
    };
    const loadedCounts = countOf(loaded.blocks);
    const builtCounts = countOf(built.doc.blocks);
    for (const type of ["list_item", "table_row", "table_cell", "table_header"]) expect(builtCounts.get(type) ?? 0, type).toBeGreaterThan(0);
    expect(Object.fromEntries(loadedCounts)).toEqual(Object.fromEntries(builtCounts));
  });

  it("names plain paragraphs to type in, one in the middle and one near the end", () => {
    const built = buildBenchDoc(20_000);
    const index = (id: string) => built.doc.blocks.findIndex((block) => block.id === id);
    expect(built.doc.blocks[index(built.middleParagraphId)]!.type).toBe("paragraph");
    expect(built.doc.blocks[index(built.endParagraphId)]!.type).toBe("paragraph");
    expect(index(built.middleParagraphId)).toBeLessThanOrEqual(built.doc.blocks.length / 2);
    expect(index(built.endParagraphId)).toBeGreaterThan(built.doc.blocks.length - 12);
  });

  it("builds a many-blocks document for any count, fewer than 5 or fractional included", () => {
    for (const [asked, made] of [[100, 100], [4, 4], [1, 1], [2.7, 2], [0, 1], [Number.NaN, 1]] as const) {
      const built = buildManyBlocksDoc(asked);
      expect(built.doc.blocks, String(asked)).toHaveLength(made);
      const ids = new Set(built.doc.blocks.map((block) => block.id));
      expect(ids.has(built.middleParagraphId), String(asked)).toBe(true);
      expect(ids.has(built.endParagraphId), String(asked)).toBe(true);
    }
  });
});
