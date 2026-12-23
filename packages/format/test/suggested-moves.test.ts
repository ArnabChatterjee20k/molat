// A block suggested to move is written once, where it is now: the empty block that keeps its former place never is (#543).
import { createEditor } from "@molat/engine";
import type { Doc } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { toHTML, toMarkdown } from "../src/index.ts";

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
    for (const suggestions of ["accepted", "markup"] as const) {
      for (const ids of [true, false]) expect(toMarkdown(doc, { ids, suggestions })).toBe(toMarkdown(direct, { ids, suggestions }));
    }
    for (const suggestions of ["accepted", "markup"] as const) expect(toHTML(doc, { suggestions })).toBe(toHTML(direct));
  });
});
