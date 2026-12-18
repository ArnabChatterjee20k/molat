// Strings with lone UTF-16 surrogates: Yjs writes map keys, format keys and text as UTF-8, where
// a lone surrogate becomes U+FFFD. The writer stores them that way too, so it and its peers read
// the same document (#138).
import { describe, expect, it } from "vitest";
import type { Block, Operation } from "@molat/engine";
import { readDoc } from "../src/index.ts";
import { Network, editorDoc, storedDoc } from "./support/replicas.ts";
import { testSchema } from "./support/schema.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";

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
    expect(JSON.stringify(written)).not.toMatch(/\\ud[89a-f]/i);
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

describe("a surrogate pair split across operations in one batch", () => {
  const hi = (): Operation => insert({ id: "x", type: "paragraph", content: [{ text: "hi" }] });
  const textOf = (doc: { blocks: readonly Block[] }) => doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));

  const batches: Array<[string, Operation[], string]> = [
    [
      "two insert operations",
      [
        { type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "\uD83D" }] },
        { type: "insert_inline", blockId: "x", offset: 3, inlines: [{ text: "\uDE00" }] },
      ],
      "hi\u{1F600}",
    ],
    ["two inlines of one operation", [{ type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "a\uD83D" }, { text: "\uDE00b" }] }], "hia\u{1F600}b"],
  ];

  it.each(batches)("in %s: every replica keeps the pair", (_, ops, expected) => {
    const { net, a, b } = pair();
    a.edit([hi()]);
    net.settle();
    a.edit(ops);
    net.settle();
    expect(textOf(readDoc(a.ydoc, testSchema))).toStrictEqual([expected]);
    expect(textOf(b.doc)).toStrictEqual([expected]);
    expect(readDoc(b.ydoc, testSchema)).toStrictEqual(readDoc(a.ydoc, testSchema));
  });

  const unpaired: Array<[string, Operation[]]> = [
    ["a high half alone", [{ type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "\uD83D" }] }]],
    ["a low half alone", [{ type: "insert_inline", blockId: "x", offset: 0, inlines: [{ text: "\uDE00" }] }]],
    [
      "halves with different marks",
      [
        { type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "\uD83D", marks: [{ type: "bold" }] }] },
        { type: "insert_inline", blockId: "x", offset: 3, inlines: [{ text: "\uDE00" }] },
      ],
    ],
    [
      "halves inserted low first",
      [
        { type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "\uDE00" }] },
        { type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "\uD83D" }] },
      ],
    ],
    [
      "halves with text inserted between them",
      [
        { type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "\uD83D" }] },
        { type: "insert_inline", blockId: "x", offset: 3, inlines: [{ text: "\uDE00" }] },
        { type: "insert_inline", blockId: "x", offset: 3, inlines: [{ text: "-" }] },
      ],
    ],
  ];

  it.each(unpaired)("with %s: the writer and its peer store U+FFFD", (_, ops) => {
    const { net, a, b } = pair();
    a.edit([hi()]);
    net.settle();
    a.edit(ops);
    net.settle();
    const written = readDoc(a.ydoc, testSchema);
    expect(JSON.stringify(written)).not.toMatch(/\\ud[89a-f]/i);
    expect(JSON.stringify(written)).toContain("\uFFFD");
    expect(readDoc(b.ydoc, testSchema)).toStrictEqual(written);
    expect(textOf(b.doc)).toStrictEqual(textOf(written));
  });
});

describe("a stored surrogate pair cut by a later operation (#227)", () => {
  // Yjs replaces each half of a stored pair it cuts with U+FFFD (ContentString.splice), on the
  // writer and on every peer that integrates the cut. The peer's editor must read the same.
  const cuts: Array<[string, Operation]> = [
    ["split_block between its halves", { type: "split_block", blockId: "x", offset: 2, newBlockId: "y" }],
    ["remove_inline ending between its halves", { type: "remove_inline", blockId: "x", offset: 0, length: 2 }],
    ["remove_inline starting between its halves", { type: "remove_inline", blockId: "x", offset: 2, length: 2 }],
    ["insert_inline between its halves", { type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "-" }] }],
    ["add_mark ending between its halves", { type: "add_mark", blockId: "x", from: 0, to: 2, mark: { type: "bold" } }],
    ["a comment (a review mark) ending between its halves", { type: "add_mark", blockId: "x", from: 0, to: 2, mark: { type: "comment", attrs: { id: "c1" } } }],
  ];

  it.each(cuts)("%s: the peer's editor Doc equals its Y.Doc, with U+FFFD for each half", (_, op) => {
    const { net, a, b } = pair();
    a.edit([insert({ id: "x", type: "paragraph", content: [{ text: "a\u{1F600}b" }] })]);
    net.settle();
    a.edit([op]);
    net.settle();
    const stored = readDoc(b.ydoc, testSchema);
    expect(JSON.stringify(stored)).not.toMatch(/\\ud[89a-f]/i);
    expect(JSON.stringify(stored)).toContain("\uFFFD");
    expect(readDoc(a.ydoc, testSchema)).toStrictEqual(stored);
    expect(editorDoc(b)).toStrictEqual(storedDoc(b));
  });

  it("split_block between its halves gives each block one U+FFFD", () => {
    const { net, a, b } = pair();
    a.edit([insert({ id: "x", type: "paragraph", content: [{ text: "a\u{1F600}b" }] })]);
    net.settle();
    a.edit([{ type: "split_block", blockId: "x", offset: 2, newBlockId: "y" }]);
    net.settle();
    expect(editorDoc(b).blocks.map((block) => block.content)).toStrictEqual([[{ text: "a\uFFFD" }], [{ text: "\uFFFDb" }]]);
  });
});

describe("many lone halves in one batch", () => {
  // One operation whose inlines each end in a lone high half and alternate marks, so no two join:
  // every half is replaced with U+FFFD. Replacing them one edit at a time was quadratic.
  const lonely = (count: number): Operation => ({
    type: "insert_inline",
    blockId: "x",
    offset: 0,
    inlines: Array.from({ length: count }, (_, i) => (i % 2 === 0 ? { text: "x\uD83D" } : { text: "x\uD83D", marks: [{ type: "bold" }] })),
  });

  const timed = (count: number) => {
    const { net, a, b } = pair();
    a.binding.applyOperations([insert({ id: "x", type: "paragraph", content: [{ text: "hi" }] })]);
    const started = performance.now();
    a.binding.applyOperations([lonely(count)]);
    const elapsed = performance.now() - started;
    return { net, a, b, elapsed };
  };

  it("are all replaced within the time budget", () => {
    timed(100);
    // Take the fastest of three runs: a loaded CI runner adds noise to one run (#450), while a
    // quadratic replacement would be slow on every run.
    const runs = [timed(3000), timed(3000), timed(3000)];
    const { net, a, b, elapsed } = runs.reduce((fastest, run) => (run.elapsed < fastest.elapsed ? run : fastest));
    expect(elapsed).toBeLessThan(timeBudgetMs());
    net.settle();
    const written = readDoc(a.ydoc, testSchema);
    const text = JSON.stringify(written);
    expect(text).not.toMatch(/\\ud[89a-f]/i);
    expect(text.split("\uFFFD").length - 1).toBe(3000);
    expect(readDoc(b.ydoc, testSchema)).toStrictEqual(written);
  });
});
