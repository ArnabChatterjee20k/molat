// Two people in one toggle: whatever they do at once, it still has a title and nothing they wrote is lost.
import { describe, expect, it } from "vitest";
import type { Block, Doc, Operation } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const outline = (doc: Doc): unknown[] => doc.blocks.map(function shape(block): unknown {
  return block.children ? block.children.map(shape) : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");
});
const insert = (blockId: string, offset: number, text: string): Operation => ({ type: "insert_inline", blockId, offset, inlines: [{ text }] });

function together(ana: Operation[] | ((pair: Pair) => void), ben: Operation[]): Pair {
  const pair = new Pair([{ id: "t", type: "toggle", children: [p("a", "Title"), p("b", "Body")] }, p("z", "after")]);
  if (typeof ana === "function") ana(pair);
  else pair.sides[0].editor.apply({ ops: ana, actor: pair.sides[0].editor.actor });
  pair.sides[1].editor.apply({ ops: ben, actor: pair.sides[1].editor.actor });
  pair.settle();
  pair.expectEditorsMatch();
  return pair;
}

describe("a toggle two people edit at once", () => {
  it("keeps the title one types and the body the other adds", () => {
    const pair = together([insert("a", 5, "!")], [insert("b", 4, "?"), { type: "insert_block", parentId: "t", index: 2, block: p("c", "More") }]);
    expect(outline(pair.sides[0].editor.doc)).toEqual([["Title!", "Body?", "More"], "after"]);
  });

  it("has the next block as its title when one removes the title", () => {
    const pair = together([{ type: "remove_block", blockId: "a" }], [insert("b", 4, "?")]);
    expect(outline(pair.sides[1].editor.doc)).toEqual([["Body?"], "after"]);
  });

  it("keeps what one types in it while the other takes it away, and undo brings it back", () => {
    const pair = together(({ sides: [ana] }) => {
      const start = { blockId: "a", offset: 0 };
      ana.editor.apply({ ops: [], actor: ana.editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: start, head: start } });
      expect(ana.editor.run("deleteBackward").ok).toBe(true);
    }, [insert("b", 4, "?")]);
    expect(outline(pair.sides[1].editor.doc)).toEqual(["Title", "Body?", "after"]);
    expect(pair.sides[0].editor.run("undo").ok).toBe(true);
    pair.settle();
    pair.expectEditorsMatch();
    expect(outline(pair.sides[1].editor.doc)).toEqual([["Title", "Body?"], "after"]);
  });
});
