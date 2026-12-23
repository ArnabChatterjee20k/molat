// A block suggested to move is written once, where it was or where it is now. Only "markup" writes the empty block that
// keeps its former place, so that reading it back gives the same document (#543, #541).
import { createEditor, defaultSchemaSpec } from "@molat/engine";
import type { Doc } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";

const actor = { kind: "user", id: "u1" } as const;
const text = (id: string) => ({ id, type: "paragraph", content: [{ text: id }] });

/** Two blocks moved out of a quote, which leaves nothing else in it, and one from the top level. */
function moved(isSuggesting: boolean): Doc {
  const doc: Doc = { blocks: [text("a"), { id: "q", type: "blockquote", children: [text("b"), text("c")] }, text("d"), text("e")] };
  const editor = createEditor({ doc, actor });
  editor.run("setSuggesting", { on: isSuggesting });
  const moves = [["b", "d"], ["c", "b"], ["a", "c"]] as const;
  // The last to leave the quote takes it along, as the commands that move blocks out do.
  for (const [blockId, after] of moves) {
    const isLast = !isSuggesting && blockId === "c";
    const siblings = editor.doc.blocks.filter((block) => block.id !== blockId);
    const index = siblings.findIndex((block) => block.id === after) + 1;
    const result = editor.apply({ ops: [{ type: "move_block", blockId, parentId: null, index }, ...(isLast ? [{ type: "remove_block" as const, blockId: "q" }] : [])], actor });
    if (!result.ok) throw new Error(result.error.message);
  }
  return editor.doc;
}

describe("a document with suggested moves", () => {
  test("is written as if they were made, unless they are left out", () => {
    const doc = moved(true);
    expect(doc.blocks.map((block) => block.id)).toContain("q");
    const direct = moved(false);
    expect(direct.blocks.map((block) => block.id)).toEqual(["d", "b", "c", "a", "e"]);
    expect(toMarkdown(doc)).toBe("a\n\n> b\n>\n> c\n\nd\n\ne\n");
    expect(toMarkdown(doc, { suggestions: "accepted" })).toBe("d\n\nb\n\nc\n\na\n\ne\n");
    expect(toMarkdown(doc, { ids: true, suggestions: "accepted" })).toBe(toMarkdown(direct, { ids: true, suggestions: "accepted" }));
    expect(toHTML(doc, { suggestions: "accepted" })).toBe(toHTML(direct));
  });

  test("reads back from markup as it was, and by default as if they were made", () => {
    const doc = moved(true);
    const direct = moved(false);
    for (const [text, read] of [[toMarkdown(doc, { ids: true }), fromMarkdown], [toHTML(doc, { suggestions: "markup" }), fromHTML]] as const) {
      expect(read(text, defaultSchemaSpec, { keepReviewMarks: true })).toEqual({ ok: true, value: doc });
      expect(read(text, defaultSchemaSpec)).toEqual({ ok: true, value: direct });
    }
  });
});
