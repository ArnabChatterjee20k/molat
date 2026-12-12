// Strings with lone UTF-16 surrogates: Yjs writes map keys, format keys and text as UTF-8, where
// a lone surrogate becomes U+FFFD. The writer stores them that way too, so it and its peers read
// the same document (#138).
import { describe, expect, it } from "vitest";
import type { Block, Operation } from "@molat/engine";
import { readDoc } from "../src/index.ts";
import { Network } from "./support/replicas.ts";
import { testSchema } from "./support/schema.ts";

const lone = "\uD800";

function pair() {
  const net = new Network();
  return { net, a: net.add("a", 1), b: net.add("b", 2) };
}

const insert = (block: Block, parentId: string | null = null): Operation => ({ type: "insert_block", parentId, index: 0, block });

const cases: Array<[string, Operation[]]> = [
  ["a block id", [insert({ id: `x${lone}`, type: "paragraph", content: [{ text: "kept" }] })]],
  ["a block type", [insert({ id: "x", type: `para${lone}`, content: [{ text: "kept" }] })]],
  ["text", [insert({ id: "x", type: "paragraph", content: [{ text: `a${lone}b` }] })]],
  ["a mark type", [insert({ id: "x", type: "paragraph", content: [{ text: "kept", marks: [{ type: `bo${lone}ld` }] }] })]],
  ["a comment's attrs", [insert({ id: "x", type: "paragraph", content: [{ text: "kept", marks: [{ type: "comment", attrs: { id: `c${lone}` } }] }] })]],
  ["an atom type", [insert({ id: "x", type: "paragraph", content: [{ text: "k" }, { type: `men${lone}tion` }] })]],
  ["a child block id", [insert({ id: "q", type: "quote", children: [{ id: `c\uDFFF`, type: "paragraph", content: [{ text: "kept" }] }] })]],
  [
    "later operations by the writer, with the ids it chose",
    [
      insert({ id: `x${lone}`, type: "paragraph", content: [{ text: "hello" }] }),
      { type: "insert_inline", blockId: `x${lone}`, offset: 5, inlines: [{ text: `!${lone}` }] },
      { type: "add_mark", blockId: `x${lone}`, from: 0, to: 2, mark: { type: `b${lone}` } },
      { type: "remove_mark", blockId: `x${lone}`, from: 0, to: 1, markType: `b${lone}` },
      { type: "split_block", blockId: `x${lone}`, offset: 3, newBlockId: `y${lone}`, newBlockType: `h${lone}` },
      { type: "set_block", blockId: `y${lone}`, blockType: `t${lone}` },
      { type: "insert_block", parentId: null, index: 2, block: { id: `q${lone}`, type: "quote", children: [] } },
      { type: "move_block", blockId: `y${lone}`, parentId: `q${lone}`, index: 0 },
      { type: "merge_block", blockId: `y${lone}`, intoBlockId: `x${lone}` },
      { type: "remove_inline", blockId: `x${lone}`, offset: 0, length: 1 },
      { type: "remove_block", blockId: `q${lone}` },
    ],
  ],
];

describe("lone surrogates", () => {
  it.each(cases)("in %s: the writer and its peer read the same document", (_, ops) => {
    const { net, a, b } = pair();
    a.binding.applyOperations(ops);
    net.settle();
    const written = readDoc(a.ydoc, testSchema);
    expect(written.blocks.length).toBeGreaterThan(0);
    expect(readDoc(b.ydoc, testSchema)).toStrictEqual(written);
    expect(JSON.stringify(written)).not.toMatch(/\\ud[89ab]/i);
  });

  it("the peer's editor gets the block's content, not an empty block", () => {
    const { net, a, b } = pair();
    a.edit([insert({ id: `x${lone}`, type: "paragraph", content: [{ text: "kept" }] })]);
    net.settle();
    expect(b.doc.blocks).toStrictEqual([{ id: "x�", type: "paragraph", content: [{ text: "kept" }] }]);
  });
});

describe("lone surrogates in the writer's own ids", () => {
  it("isShown and anchorPoint find the block the writer named", () => {
    const { net, a, b } = pair();
    a.edit([insert({ id: `x${lone}`, type: "paragraph", content: [{ text: "hello" }] })]);
    net.settle();
    expect(a.binding.isShown(`x${lone}`)).toBe(true);
    const anchor = a.binding.anchorPoint({ blockId: `x${lone}`, offset: 3 });
    expect(b.binding.resolveAnchor(JSON.parse(JSON.stringify(anchor)))).toEqual({ blockId: "x�", offset: 3 });
  });
});
