import { createEditor, defaultSchema, findBlockSuggestions, tableGrid } from "@molat/engine";
import type { Actor, Doc, Editor, Selection } from "@molat/engine";
import { fromMarkdown, toMarkdown } from "@molat/format";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { blocksToConvert, maxConversionChars, readConvertedBlock, suggestConversion } from "../src/block-conversion.ts";
import { createStubModel } from "../src/stub-model.ts";
import { collectAnswer } from "../src/writer-model.ts";

const you: Actor = { kind: "user", id: "you" };
const agent: Actor = { kind: "agent", id: "molat-writer", model: "demo", runId: "run-1" };

function docOf(markdown: string): Doc {
  const read = fromMarkdown(markdown, defaultSchema.spec);
  if (!read.ok) throw new Error(read.error.message);
  return read.value;
}
const caretIn = (blockId: string): Selection => between(blockId, 0, blockId, 0);
const between = (from: string, fromOffset: number, to: string, toOffset: number): Selection => ({ kind: "text", anchor: { blockId: from, offset: fromOffset }, head: { blockId: to, offset: toOffset } });
const three = "# Title <!-- b:t -->\n\nSaved first. Merged later. <!-- b:a -->\n\nNever lost. <!-- b:b -->\n\nEnd. <!-- b:c -->\n";

async function convert(editor: Editor, to: "list" | "table"): Promise<string> {
  const target = blocksToConvert(editor.doc, editor.selection, to);
  if (!target.ok) throw new Error(target.error.message);
  const answer = await collectAnswer(createStubModel({ pieceDelayMs: 0 }).run({ kind: "convert", to, markdown: target.value.markdown }), maxConversionChars);
  const block = readConvertedBlock(answer, to, defaultSchema.spec);
  if (!block.ok) throw new Error(block.error.message);
  const suggested = suggestConversion(editor, target.value, block.value, agent);
  if (!suggested.ok) throw new Error(suggested.error.message);
  return suggested.value;
}

describe("turning blocks into a list or a table", () => {
  test.each(["list", "table"] as const)("a %s is one suggestion by the agent: rejecting leaves the text as it was, accepting replaces it, and my undo leaves it", async (to) => {
    const doc = docOf(three);
    const editor = createEditor({ doc, actor: you, selection: between("b", 3, "a", 2) });
    const suggestion = await convert(editor, to);
    const found = findBlockSuggestions(editor.doc);
    expect(new Set(found.map((one) => one.suggestion))).toEqual(new Set([suggestion]));
    expect(found.every((one) => one.author.kind === "agent" && one.author.runId === "run-1")).toBe(true);
    expect(editor.can("undo")).toBe(false);
    const accepted = to === "list"
      ? "# Title\n\n- Saved first.\n- Merged later.\n- Never lost.\n\nEnd.\n"
      : "# Title\n\n| No. | Point |\n| --- | --- |\n| 1 | Saved first. |\n| 2 | Merged later. |\n| 3 | Never lost. |\n\nEnd.\n";
    expect(toMarkdown(editor.doc, { suggestions: "accepted" })).toBe(accepted);
    expect(editor.run("rejectSuggestion", { suggestion }).ok).toBe(true);
    expect(editor.doc).toEqual(doc);
    editor.run("undo");
    expect(editor.run("acceptSuggestion", { suggestion }).ok).toBe(true);
    expect(toMarkdown(editor.doc)).toBe(accepted);
  });

  test("header cells of an answer stay in their column", () => {
    const editor = createEditor({ doc: docOf(three), actor: you, selection: between("a", 0, "b", 3) });
    const target = blocksToConvert(editor.doc, editor.selection, "table");
    const answer = readConvertedBlock("<table><tr><th>First</th><td>saved</td></tr><tr><td>Then</td><th>merged</th></tr></table>", "table", defaultSchema.spec);
    if (!target.ok || !answer.ok) throw new Error("expected a table");
    expect(suggestConversion(editor, target.value, answer.value, agent).ok).toBe(true);
    const grid = tableGrid(editor.doc.blocks.find((block) => block.type === "table")!);
    expect(grid.ok && grid.value.problems).toEqual([]);
  });

  test("a list becomes a table from a caret in one item, and a selection that ends at the start of the next block leaves that block out", () => {
    const doc = docOf("- One\n- Two\n\nAfter <!-- b:x -->\n");
    const item = doc.blocks[0]!.children![0]!.children?.[0]?.id ?? doc.blocks[0]!.children![0]!.id;
    const fromCaret = blocksToConvert(doc, caretIn(item), "table");
    expect(fromCaret.ok && fromCaret.value.blockIds).toEqual([doc.blocks[0]!.id]);
    const upToNext = blocksToConvert(doc, between(item, 0, "x", 0), "table");
    expect(upToNext.ok && upToNext.value.blockIds).toEqual([doc.blocks[0]!.id]);
  });

  test("a table becomes a list, one item for each row", async () => {
    const doc = docOf("| Day | Task |\n| --- | --- |\n| Mon | Write |\n");
    const cell = doc.blocks[0]!.children!.at(-1)!.children![0]!.children![0]!;
    const editor = createEditor({ doc, actor: you, selection: caretIn(cell.id) });
    await convert(editor, "list");
    expect(toMarkdown(editor.doc, { suggestions: "accepted" })).toBe("- Day: Task\n- Mon: Write\n");
  });

  test("text changed while the agent works is not replaced, and an edit elsewhere does not matter", async () => {
    const editor = createEditor({ doc: docOf(three), actor: you, selection: caretIn("a") });
    const target = blocksToConvert(editor.doc, editor.selection, "list");
    const block = readConvertedBlock("- x <!-- b:c -->\n", "list", defaultSchema.spec);
    if (!target.ok || !block.ok) throw new Error("no target");
    editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: "new", type: "paragraph", content: [{ text: "Above" }] } }], actor: you });
    expect(suggestConversion(editor, target.value, block.value, agent).ok).toBe(true);
    expect(editor.doc.blocks.map((one) => one.type)).toEqual(["paragraph", "heading", "paragraph", "bullet_list", "paragraph", "paragraph"]);

    const second = createEditor({ doc: docOf(three), actor: you });
    second.apply({ ops: [{ type: "insert_inline", blockId: "a", offset: 0, inlines: [{ text: "New: " }] }], actor: you });
    const before = second.doc;
    const refused = suggestConversion(second, target.value, block.value, agent);
    expect(!refused.ok && refused.error.code).toBe("changed");
    second.apply({ ops: [{ type: "remove_block", blockId: "a" }], actor: you });
    const gone = suggestConversion(second, target.value, block.value, agent);
    expect(!gone.ok && gone.error.code).toBe("changed");
    expect(before.blocks).toHaveLength(4);
  });

  test("refuses no text, the same type, an image, and text with a suggestion", async () => {
    const codeOf = (doc: Doc, selection: Selection, to: "list" | "table" = "list") => {
      const read = blocksToConvert(doc, selection, to);
      return read.ok ? "ok" : read.error.code;
    };
    expect(codeOf({ blocks: [{ id: "p", type: "paragraph", content: [] }] }, caretIn("p"))).toBe("no_text");
    const list = docOf("- One\n");
    expect(codeOf(list, { kind: "blocks", blockIds: [list.blocks[0]!.id] })).toBe("same_type");
    const withImage = docOf("One <!-- b:a -->\n\n![x](https://example.com/x.png)\n\nTwo <!-- b:b -->\n");
    expect(codeOf(withImage, between("a", 0, "b", 1))).toBe("not_text");
    const editor = createEditor({ doc: docOf(three), actor: you, selection: caretIn("a") });
    await convert(editor, "list");
    expect(codeOf(editor.doc, caretIn("a"), "table")).toBe("overlaps_suggestion");
  });

  test("an answer that is not one list or table is refused, hostile ones within the time budget", () => {
    for (const answer of ["Sure! Here it is:\n\n- One\n", "Just text", "", "- a\n\n| b |\n| --- |\n"]) expect(readConvertedBlock(answer, "list", defaultSchema.spec).ok).toBe(false);
    for (const hostile of ["- ".repeat(9_999) + "x", "| ".repeat(9_999), "[".repeat(19_999), "- *".repeat(6_000), "x".repeat(400_000)]) {
      readConvertedBlock(hostile, "table", defaultSchema.spec);
      const { ms, value } = timeFastest(() => readConvertedBlock(hostile, "table", defaultSchema.spec));
      expect(value.ok).toBe(false);
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });
});
