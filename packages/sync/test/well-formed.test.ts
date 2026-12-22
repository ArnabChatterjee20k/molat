// Strings with lone UTF-16 surrogates: Yjs writes map keys, format keys and text as UTF-8, where
// a lone surrogate becomes U+FFFD. The writer stores them that way too, so it and its peers read
// the same document (#138).
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { Block, Operation } from "@molat/engine";
import { readDoc } from "../src/index.ts";
import { Network, editorDoc, storedDoc } from "./support/replicas.ts";
import { testSchema } from "./support/schema.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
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

describe("a pair cut by a review mark stays cut (#227)", () => {
  const textLength = (block: Block): number => (block.content ?? []).reduce((sum, inline) => sum + ("text" in inline && typeof inline.text === "string" ? inline.text.length : 1), 0);
  const comment = (from: number, to: number, id = "c1"): Operation => ({ type: "add_mark", blockId: "x", from, to, mark: { type: "comment", attrs: { id } } });
  const uncomment = (from: number, to: number): Operation => ({ type: "remove_mark", blockId: "x", from, to, markType: "comment", attrs: { id: "c1" } });
  const later: Array<[string, Operation[]]> = [
    ["the same comment extended over the whole text", [comment(0, 4)]],
    ["the same comment added to the rest of the text", [comment(2, 4)]],
    ["the comment removed from the whole text", [uncomment(0, 4)]],
    ["the comment removed, then added over the whole text", [uncomment(0, 2), comment(0, 4)]],
    ["another comment over the whole text", [comment(0, 4, "c2")]],
    ["a split_block between the halves", [{ type: "split_block", blockId: "x", offset: 2, newBlockId: "y" }]],
  ];

  it.each(later)("%s: both Y.Docs, the peer's editor and a reload read the same", (_, ops) => {
    const { net, a, b } = pair();
    a.edit([insert({ id: "x", type: "paragraph", content: [{ text: "a\u{1F600}b" }] })]);
    a.edit([comment(0, 2)]);
    net.settle();
    for (const op of ops) {
      a.edit([op]);
      net.settle();
      const stored = readDoc(b.ydoc, testSchema);
      expect(JSON.stringify(stored).split("\uFFFD").length - 1).toBe(2);
      expect(readDoc(a.ydoc, testSchema)).toStrictEqual(stored);
      expect(editorDoc(b)).toStrictEqual(storedDoc(b));
    }
    // A replica that joins now and gets a change made by the writer after it.
    const c = net.add("c", 3);
    expect(editorDoc(c)).toStrictEqual(storedDoc(b));
    b.edit([comment(1, 2, "c3")]);
    net.settle();
    expect(editorDoc(b)).toStrictEqual(storedDoc(b));
    expect(editorDoc(c)).toStrictEqual(storedDoc(b));
  });

  it("a comment removed from half of a pair it covers cuts the pair for good, with the marks it had", () => {
    const { net, a, b } = pair();
    a.edit([insert({ id: "x", type: "paragraph", content: [{ text: "a\u{1F600}b", marks: [{ type: "bold" }, { type: "comment", attrs: { id: "c1" } }] }] })]);
    a.edit([uncomment(2, 4)]);
    net.settle();
    const bold = { type: "bold" };
    expect(editorDoc(b).blocks[0]!.content).toStrictEqual([
      { text: "a\uFFFD", marks: [bold, { type: "comment", attrs: { id: "c1" } }] },
      { text: "\uFFFDb", marks: [bold] },
    ]);
    a.edit([comment(0, 4)]);
    net.settle();
    expect(editorDoc(b)).toStrictEqual(storedDoc(b));
    expect(readDoc(a.ydoc, testSchema)).toStrictEqual(readDoc(b.ydoc, testSchema));
  });

  it("bold that cuts a pair already bold here changes no mark, and the peer's editor still reads the cut", () => {
    const { net, a, b } = pair();
    const c = net.add("c", 3);
    a.edit([insert({ id: "x", type: "paragraph", content: [{ text: "a\u{1F600}b" }] })]);
    net.settle();
    a.edit([{ type: "add_mark", blockId: "x", from: 0, to: 4, mark: { type: "bold" } }]);
    b.edit([{ type: "add_mark", blockId: "x", from: 2, to: 4, mark: { type: "bold" } }]);
    net.settle([], true);
    expect(editorDoc(c).blocks[0]!.content).toStrictEqual([{ text: "a\uFFFD\uFFFDb", marks: [{ type: "bold" }] }]);
    expect(editorDoc(c)).toStrictEqual(storedDoc(c));
  });

  it("for any marks and edits at any offsets, a replica that only reads equals its Y.Doc", () => {
    const at = fc.nat(7);
    const step = fc.oneof(
      fc.record({ kind: fc.constantFrom("comment" as const, "uncomment" as const, "bold" as const), from: at, to: at, id: fc.constantFrom("c1", "c2") }),
      fc.record({ kind: fc.constantFrom("type" as const, "remove" as const), from: at, to: at, id: fc.constant("") }),
    );
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(1), step), { maxLength: 8 }), fc.array(fc.nat(), { maxLength: 8 }), (steps, picks) => {
        const net = new Network();
        const writers = [net.add("a", 1), net.add("b", 2)];
        const reader = net.add("c", 3);
        writers[0]!.edit([insert({ id: "x", type: "paragraph", content: [{ text: "a\u{1F600}\u{1F601}b" }] })]);
        net.settle();
        steps.forEach(([writer, { kind, from, to, id }], i) => {
          const replica = writers[writer]!;
          const length = textLength(replica.doc.blocks[0]!);
          const [start, end] = [Math.min(from, to, length), Math.min(Math.max(from, to), length)];
          const ops: Record<typeof kind, Operation> = {
            comment: { type: "add_mark", blockId: "x", from: start, to: end, mark: { type: "comment", attrs: { id } } },
            uncomment: { type: "remove_mark", blockId: "x", from: start, to: end, markType: "comment", attrs: { id } },
            bold: { type: "add_mark", blockId: "x", from: start, to: end, mark: { type: "bold" } },
            type: { type: "insert_inline", blockId: "x", offset: start, inlines: [{ text: "-" }] },
            remove: { type: "remove_inline", blockId: "x", offset: start, length: end - start },
          };
          replica.edit([ops[kind]]);
          if (picks[i] !== undefined) net.deliver(picks[i]!, true);
        });
        net.settle(picks, true);
        expect(editorDoc(reader)).toStrictEqual(storedDoc(reader));
        for (const replica of writers) expect(storedDoc(replica)).toStrictEqual(storedDoc(reader));
        expect(JSON.stringify(storedDoc(reader))).not.toMatch(/\\ud[89a-f]/i);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("a comment whose edges are not inside a pair leaves the text alone", () => {
    const { net, a, b } = pair();
    a.edit([insert({ id: "x", type: "paragraph", content: [{ text: "a\u{1F600}b" }] })]);
    a.edit([comment(1, 3)]);
    net.settle();
    expect(editorDoc(b).blocks[0]!.content).toStrictEqual([{ text: "a" }, { text: "\u{1F600}", marks: [{ type: "comment", attrs: { id: "c1" } }] }, { text: "b" }]);
    expect(editorDoc(a)).toStrictEqual(storedDoc(a));
  });
});

describe("the stored attrs of a block whose id is stored otherwise (#227)", () => {
  it.each<[string, Operation[]]>([
    ["insert_block", [insert({ id: `x${lone}`, type: "heading", attrs: { level: 2, title: `t${lone}` }, content: [] })]],
    ["insert_block, on a child", [insert({ id: "q", type: "quote", children: [{ id: `x${lone}`, type: "heading", attrs: { level: 2, title: `t${lone}` }, content: [] }] })]],
    ["set_block", [insert({ id: `x${lone}`, type: "paragraph", content: [] }), { type: "set_block", blockId: `x${lone}`, blockType: "heading", attrs: { level: 2, title: `t${lone}` } }]],
    ["split_block", [insert({ id: "x", type: "paragraph", content: [] }), { type: "split_block", blockId: "x", offset: 0, newBlockId: `y${lone}`, newBlockAttrs: { title: `t${lone}` } }]],
  ])("%s: the writer's editor gets no change to an id it doesn't have", (_, ops) => {
    const { net, a, b } = pair();
    for (const op of ops) a.edit([op]);
    expect(a.received).toStrictEqual([]);
    net.settle();
    expect(editorDoc(b)).toStrictEqual(storedDoc(a));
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
