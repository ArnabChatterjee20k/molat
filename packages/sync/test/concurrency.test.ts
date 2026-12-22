// Named concurrent edge cases. Each starts from one synced document, edits two replicas
// without syncing, then syncs in both delivery orders.
import { describe, expect, it } from "vitest";
import type { Block, Doc, Operation } from "@molat/engine";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { canonicalDoc } from "./support/reference-applier.ts";
import { schemaProblems } from "./support/schema.ts";

const p = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const quote = (id: string, children: Block[] = []): Block => ({ id, type: "quote", children });

/** Runs `edits` concurrently from `blocks`, syncs in the given order, checks convergence, returns the Doc. */
function concurrently(blocks: Block[], edits: Operation[][], order: "forward" | "backward" = "forward"): { doc: Doc; replicas: Replica[]; net: Network } {
  const net = new Network();
  const replicas = edits.map((_, i) => net.add(`r${i}`, i + 1));
  replicas[0]!.edit(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  net.settle();
  edits.forEach((ops, i) => replicas[i]!.edit(ops));
  // forward: deliver oldest first; backward: newest first.
  while (net.inFlight.length > 0) net.deliver(order === "forward" ? 0 : net.inFlight.length - 1);
  const doc = storedDoc(replicas[0]!);
  for (const replica of replicas) {
    expect(storedDoc(replica)).toEqual(doc);
    expect(editorDoc(replica)).toEqual(doc);
  }
  expect(schemaProblems(doc)).toEqual([]);
  return { doc, replicas, net };
}

const ids = (blocks: readonly Block[]): string[] => blocks.map((block) => block.id);
const text = (block: Block | undefined): string => (block?.content ?? []).map((inline) => ("text" in inline ? inline.text : "@")).join("");

describe.each(["forward", "backward"] as const)("concurrent edits, delivered %s", (order) => {
  it("both sides type into the same text: both insertions survive", () => {
    const { doc } = concurrently(
      [p("x", "hello")],
      [
        [{ type: "insert_inline", blockId: "x", offset: 5, inlines: [{ text: " A" }] }],
        [{ type: "insert_inline", blockId: "x", offset: 5, inlines: [{ text: " B" }] }, { type: "remove_inline", blockId: "x", offset: 0, length: 1 }],
      ],
      order,
    );
    expect([" A B", " B A"].map((tail) => "ello" + tail)).toContain(text(doc.blocks[0]));
  });

  it("one side deletes a block the other edits: the delete wins", () => {
    const { doc } = concurrently(
      [p("x", "hello"), p("y", "stay")],
      [
        [{ type: "remove_block", blockId: "x" }],
        [{ type: "insert_inline", blockId: "x", offset: 0, inlines: [{ text: "typed " }] }, { type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 2 } }],
      ],
      order,
    );
    expect(ids(doc.blocks)).toEqual(["y"]);
  });

  it("each side removes one of a quote's two children: the quote, left with none, is not shown (#618)", () => {
    const { doc, replicas } = concurrently(
      [quote("q", [p("q1", "one"), p("q2", "two")]), p("y", "stay")],
      [[{ type: "remove_block", blockId: "q1" }], [{ type: "remove_block", blockId: "q2" }]],
      order,
    );
    expect(ids(doc.blocks)).toEqual(["y"]);
    for (const replica of replicas) expect(replica.binding.isShown("q")).toBe(false);
  });

  it("one side deletes a container the other adds to: the new child goes with it", () => {
    const { doc } = concurrently(
      [quote("q", [p("q1")]), p("y")],
      [
        [{ type: "remove_block", blockId: "q" }],
        [{ type: "insert_block", parentId: "q", index: 1, block: p("new", "lost") }, { type: "move_block", blockId: "y", parentId: "q", index: 0 }],
      ],
      order,
    );
    // Nothing is left, so the document shows an empty paragraph (#737).
    expect(doc.blocks).toEqual([{ id: expect.stringMatching(/^empty-/), type: "paragraph", content: [] }]);
  });

  it("two containers moved into each other: no cycle, nothing lost", () => {
    const { doc, replicas, net } = concurrently(
      [quote("qa", [p("a1", "in a")]), quote("qb", [p("b1", "in b")])],
      [[{ type: "move_block", blockId: "qa", parentId: "qb", index: 0 }], [{ type: "move_block", blockId: "qb", parentId: "qa", index: 0 }]],
      order,
    );
    // The cycle is broken at the smallest id, "qa", which stays at the top level.
    expect(ids(doc.blocks)).toEqual(["qa"]);
    expect(ids(doc.blocks[0]!.children!)).toEqual(["qb", "a1"]);
    expect(ids(doc.blocks[0]!.children![0]!.children!)).toEqual(["b1"]);

    // Editing after the cycle is settled keeps everyone in step.
    replicas[1]!.edit([{ type: "move_block", blockId: "qb", parentId: null, index: 1 }]);
    replicas[0]!.edit([{ type: "insert_block", parentId: "qa", index: 0, block: p("later") }]);
    net.settle();
    const after = storedDoc(replicas[0]!);
    for (const replica of replicas) expect(editorDoc(replica)).toEqual(after);
    expect(ids(after.blocks)).toEqual(["qa", "qb"]);
    expect(ids(after.blocks[0]!.children!)).toEqual(["later", "a1"]);
  });

  it("a three-way move cycle across three replicas resolves the same way everywhere", () => {
    const { doc } = concurrently(
      [quote("q1", [p("p1")]), quote("q2", [p("p2")]), quote("q3", [p("p3")])],
      [
        [{ type: "move_block", blockId: "q2", parentId: "q1", index: 0 }],
        [{ type: "move_block", blockId: "q3", parentId: "q2", index: 0 }],
        [{ type: "move_block", blockId: "q1", parentId: "q3", index: 0 }],
      ],
      order,
    );
    expect(ids(doc.blocks)).toEqual(["q1"]);
    expect(doc.blocks[0]!.children![0]!.id).toBe("q2");
    expect(doc.blocks[0]!.children![0]!.children![0]!.id).toBe("q3");
  });

  it("the same block moved to two places: it ends up in exactly one", () => {
    const { doc } = concurrently(
      [quote("qa", [p("pa")]), quote("qb", [p("pb")]), p("x", "moving")],
      [[{ type: "move_block", blockId: "x", parentId: "qa", index: 0 }], [{ type: "move_block", blockId: "x", parentId: "qb", index: 0 }]],
      order,
    );
    const homes = doc.blocks.filter((block) => block.children!.some((child) => child.id === "x"));
    expect(homes).toHaveLength(1);
    expect(ids(doc.blocks)).toEqual(["qa", "qb"]);
  });

  it("split on one side, type change on the other", () => {
    const { doc } = concurrently(
      [p("x", "hello world")],
      [
        [{ type: "split_block", blockId: "x", offset: 5, newBlockId: "y" }],
        [{ type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 2 } }],
      ],
      order,
    );
    expect(doc.blocks).toEqual(
      canonicalDoc({
        blocks: [
          { id: "x", type: "heading", attrs: { level: 2 }, content: [{ text: "hello" }] },
          { id: "y", type: "paragraph", content: [{ text: " world" }] },
        ],
      }).blocks,
    );
  });

  it("type and attrs changed on both sides stay a matching pair", () => {
    const { doc } = concurrently(
      [{ id: "h", type: "heading", attrs: { level: 1 }, content: [] }],
      [
        [{ type: "set_block", blockId: "h", blockType: "paragraph", attrs: {} }],
        [{ type: "set_block", blockId: "h", attrs: { level: 3 } }],
      ],
      order,
    );
    const { type, attrs } = doc.blocks[0]!;
    expect([{ type: "paragraph", attrs: undefined }, { type: "heading", attrs: { level: 3 } }]).toContainEqual({ type, attrs });
  });

  it("order keys collide when both insert at the same spot; inserting between them still works", () => {
    const { doc, replicas, net } = concurrently(
      [p("first"), p("last")],
      [[{ type: "insert_block", parentId: null, index: 1, block: p("m-a") }], [{ type: "insert_block", parentId: null, index: 1, block: p("m-b") }]],
      order,
    );
    expect(ids(doc.blocks)).toEqual(["first", "m-a", "m-b", "last"]);
    // m-a and m-b share a key; a block between them forces new keys for the run.
    replicas[0]!.edit([{ type: "insert_block", parentId: null, index: 2, block: p("between") }]);
    replicas[1]!.edit([{ type: "move_block", blockId: "last", parentId: null, index: 2 }]);
    net.settle();
    const after = storedDoc(replicas[0]!);
    for (const replica of replicas) {
      expect(storedDoc(replica)).toEqual(after);
      expect(editorDoc(replica)).toEqual(after);
    }
    expect(ids(after.blocks).filter((id) => id !== "last")).toEqual(["first", "m-a", "between", "m-b"]);
  });

  it("two comments on overlapping text both survive; two links on the same text keep one", () => {
    const { doc } = concurrently(
      [p("x", "abcdef")],
      [
        [
          { type: "add_mark", blockId: "x", from: 0, to: 4, mark: { type: "comment", attrs: { id: "c1" } } },
          { type: "add_mark", blockId: "x", from: 0, to: 6, mark: { type: "link", attrs: { href: "a" } } },
        ],
        [
          { type: "add_mark", blockId: "x", from: 2, to: 6, mark: { type: "comment", attrs: { id: "c2" } } },
          { type: "add_mark", blockId: "x", from: 0, to: 6, mark: { type: "link", attrs: { href: "b" } } },
        ],
      ],
      order,
    );
    const content = doc.blocks[0]!.content!;
    const middle = content.find((inline) => "text" in inline && inline.text.includes("c"))!;
    expect(middle.marks!.filter((mark) => mark.type === "comment")).toHaveLength(2);
    for (const inline of content) expect(inline.marks!.filter((mark) => mark.type === "link")).toHaveLength(1);
  });

  it("merge on one side while the other types into the merged block: the typing survives in the merged text", () => {
    const { doc } = concurrently(
      [p("x", "one"), p("y", "two")],
      [[{ type: "merge_block", blockId: "y", intoBlockId: "x" }], [{ type: "insert_inline", blockId: "y", offset: 3, inlines: [{ text: "!" }] }]],
      order,
    );
    expect(ids(doc.blocks)).toEqual(["x"]);
    expect(text(doc.blocks[0])).toBe("onetwo!");
  });
});

// Issue 37: splits and merges move a block boundary inside one shared text instead of copying text.
describe.each(["forward", "backward"] as const)("typing against splits and merges, delivered %s", (order) => {
  it("text typed into the tail of a concurrently split block lands in the new block", () => {
    const { doc } = concurrently(
      [p("x", "hello world")],
      [[{ type: "split_block", blockId: "x", offset: 5, newBlockId: "y" }], [{ type: "insert_inline", blockId: "x", offset: 8, inlines: [{ text: "!" }] }]],
      order,
    );
    expect(doc.blocks.map(text)).toEqual(["hello", " wo!rld"]);
    expect(ids(doc.blocks)).toEqual(["x", "y"]);
  });

  it("two concurrent splits of one block keep every character once, in order", () => {
    const { doc } = concurrently(
      [p("x", "abcdefgh")],
      [[{ type: "split_block", blockId: "x", offset: 2, newBlockId: "y" }], [{ type: "split_block", blockId: "x", offset: 5, newBlockId: "z" }]],
      order,
    );
    expect(doc.blocks.map(text)).toEqual(["ab", "cde", "fgh"]);
    expect(ids(doc.blocks)).toEqual(["x", "y", "z"]);
  });

  it("typing at the end of a block stays there while the other side splits it at the end", () => {
    const { doc } = concurrently(
      [p("x", "abc"), p("w", "next")],
      [[{ type: "split_block", blockId: "x", offset: 3, newBlockId: "y" }], [{ type: "insert_inline", blockId: "x", offset: 3, inlines: [{ text: "d" }] }]],
      order,
    );
    expect(doc.blocks.map(text)).toEqual(["abcd", "", "next"]);
  });

  it("typing at the start of the next block stays there while the other side inserts a block between", () => {
    const { doc } = concurrently(
      [p("x", "abc"), p("w", "next")],
      [
        [{ type: "insert_block", parentId: null, index: 1, block: p("n", "new") }],
        [{ type: "insert_inline", blockId: "w", offset: 0, inlines: [{ text: ">" }] }, { type: "insert_inline", blockId: "x", offset: 3, inlines: [{ text: "<" }] }],
      ],
      order,
    );
    expect(doc.blocks.map(text)).toEqual(["abc<", "new", ">next"]);
  });

  it("a split and a merge of the same blocks at once keep every character once", () => {
    const { doc } = concurrently(
      [p("x", "one"), p("y", "two")],
      [[{ type: "merge_block", blockId: "y", intoBlockId: "x" }], [{ type: "split_block", blockId: "y", offset: 1, newBlockId: "z" }]],
      order,
    );
    expect(doc.blocks.map(text).join("|")).toBe("onet|wo");
  });

  it("text typed into a removed block stays hidden", () => {
    const { doc } = concurrently(
      [p("x", "one"), p("y", "gone"), p("z", "two")],
      [[{ type: "remove_block", blockId: "y" }], [{ type: "insert_inline", blockId: "y", offset: 4, inlines: [{ text: "+" }] }]],
      order,
    );
    expect(doc.blocks.map(text)).toEqual(["one", "two"]);
  });

  it("a merge across a removed block keeps the typing in the merged block", () => {
    const { doc } = concurrently(
      [p("x", "one"), p("y", "gone"), p("z", "two")],
      [
        [{ type: "remove_block", blockId: "y" }, { type: "merge_block", blockId: "z", intoBlockId: "x" }],
        [{ type: "insert_inline", blockId: "z", offset: 0, inlines: [{ text: "+" }] }],
      ],
      order,
    );
    expect(doc.blocks.map(text)).toEqual(["one+two"]);
  });
});

describe("updates delivered out of order", () => {
  it("a key whose new value is still on its way keeps its old value (regression: split copied an empty type)", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    a.edit([{ type: "insert_block", parentId: null, index: 0, block: p("x", "hello world") }]);
    net.settle();
    a.edit([{ type: "add_mark", blockId: "x", from: 0, to: 2, mark: { type: "bold" } }]);
    a.edit([{ type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 2 } }]);
    // Deliver the set_block first: Yjs deletes the old type at once, but holds the new one
    // back until the add_mark update arrives.
    net.deliver(1);
    expect(editorDoc(b).blocks[0]!.type).toBe("paragraph");
    b.edit([{ type: "split_block", blockId: "x", offset: 5, newBlockId: "y" }]);
    net.settle();
    const doc = storedDoc(a);
    for (const replica of [a, b]) {
      expect(storedDoc(replica)).toEqual(doc);
      expect(editorDoc(replica)).toEqual(doc);
    }
    expect(doc.blocks.map((block) => block.type)).toEqual(["heading", "paragraph"]);
    expect(schemaProblems(doc)).toEqual([]);
  });
});

describe.each(["forward", "backward"] as const)("marks that exclude each other, delivered %s", (order) => {
  it("bold and code added concurrently: every replica shows code only (regression)", () => {
    const { doc } = concurrently(
      [p("x", "title")],
      [[{ type: "add_mark", blockId: "x", from: 1, to: 4, mark: { type: "bold" } }], [{ type: "add_mark", blockId: "x", from: 0, to: 4, mark: { type: "code" } }]],
      order,
    );
    expect(doc.blocks[0]!.content).toEqual([{ text: "titl", marks: [{ type: "code" }] }, { text: "e" }]);
  });

  it("removing the mark that hid another does not bring the hidden one back", () => {
    const { replicas, net } = concurrently(
      [p("x", "title")],
      [[{ type: "add_mark", blockId: "x", from: 0, to: 5, mark: { type: "bold" } }], [{ type: "add_mark", blockId: "x", from: 0, to: 5, mark: { type: "code" } }]],
      order,
    );
    replicas[0]!.edit([{ type: "remove_mark", blockId: "x", from: 0, to: 5, markType: "code" }]);
    net.settle();
    for (const replica of replicas) {
      expect(storedDoc(replica)).toEqual(editorDoc(replicas[0]!));
      expect(editorDoc(replica).blocks[0]!.content).toEqual([{ text: "title" }]);
    }
  });
});

describe("review follow-ups", () => {
  it("adding a mark that clears a conflicting one does not reveal marks it was hiding", () => {
    const { replicas, net } = concurrently(
      [p("x", "title")],
      [[{ type: "add_mark", blockId: "x", from: 0, to: 5, mark: { type: "bold" } }], [{ type: "add_mark", blockId: "x", from: 0, to: 5, mark: { type: "code" } }]],
    );
    replicas[0]!.edit([{ type: "add_mark", blockId: "x", from: 0, to: 5, mark: { type: "italic" } }]);
    net.settle();
    for (const replica of replicas) {
      expect(storedDoc(replica)).toEqual(editorDoc(replicas[0]!));
      expect(editorDoc(replica).blocks[0]!.content).toEqual([{ text: "title", marks: [{ type: "italic" }] }]);
    }
  });

  it("removing an overlapping mark with empty attrs removes only that mark on the other replica", () => {
    const { replicas, net } = concurrently(
      [{ id: "x", type: "paragraph", content: [{ text: "abc", marks: [{ type: "comment" }, { type: "comment", attrs: { id: "c1" } }] }] }],
      [[], []],
    );
    replicas[0]!.edit([{ type: "remove_mark", blockId: "x", from: 0, to: 3, markType: "comment", attrs: {} }]);
    net.settle();
    for (const replica of replicas) {
      expect(storedDoc(replica)).toEqual(editorDoc(replicas[0]!));
      expect(editorDoc(replica).blocks[0]!.content).toEqual([{ text: "abc", marks: [{ type: "comment", attrs: { id: "c1" } }] }]);
    }
  });
});

describe("independent review follow-ups", () => {
  it("re-inserting a removed block (undo) does not bring back a child a peer added meanwhile", () => {
    const { replicas, net } = concurrently(
      [quote("q", [p("q1", "kept")])],
      [[{ type: "remove_block", blockId: "q" }], [{ type: "insert_block", parentId: "q", index: 1, block: p("n1", "concurrent") }]],
    );
    replicas[0]!.edit([{ type: "insert_block", parentId: null, index: 0, block: quote("q", [p("q1", "kept")]) }]);
    net.settle();
    const doc = editorDoc(replicas[0]!);
    for (const replica of replicas) {
      expect(storedDoc(replica)).toEqual(doc);
      expect(editorDoc(replica)).toEqual(doc);
    }
    expect(ids(doc.blocks[0]!.children!)).toEqual(["q1"]);
  });

  it("two replicas undo the same removal at once: one copy wins everywhere", () => {
    const { replicas, net } = concurrently(
      [p("x", "one"), p("y", "two")],
      [[{ type: "remove_block", blockId: "x" }], [{ type: "remove_block", blockId: "x" }]],
    );
    replicas[0]!.edit([{ type: "insert_block", parentId: null, index: 0, block: p("x", "one A") }]);
    replicas[1]!.edit([{ type: "insert_block", parentId: null, index: 1, block: { id: "x", type: "heading", attrs: { level: 2 }, content: [{ text: "one B" }] } }]);
    net.settle();
    const doc = storedDoc(replicas[0]!);
    for (const replica of replicas) {
      expect(storedDoc(replica)).toEqual(doc);
      expect(editorDoc(replica)).toEqual(doc);
    }
    expect(ids(doc.blocks).filter((id) => id === "x")).toHaveLength(1);
  });

  it("re-keying a run of siblings does not cancel a concurrent move of one of them", () => {
    for (const clientOrder of [[1, 2], [2, 1]]) {
      const net = new Network();
      const a = net.add("a", clientOrder[0]!);
      const b = net.add("b", clientOrder[1]!);
      a.edit([{ type: "insert_block", parentId: null, index: 0, block: quote("q", [p("q0")]) }, { type: "insert_block", parentId: null, index: 1, block: p("s0") }]);
      net.settle();
      // s1 and s2 get the same key: both inserted after s0 at once.
      a.edit([{ type: "insert_block", parentId: null, index: 2, block: p("s1") }]);
      b.edit([{ type: "insert_block", parentId: null, index: 2, block: p("s2") }]);
      net.settle();
      a.edit([{ type: "insert_block", parentId: null, index: 3, block: p("between") }]);
      b.edit([{ type: "move_block", blockId: "s2", parentId: "q", index: 0 }]);
      net.settle();
      const doc = storedDoc(a);
      for (const replica of [a, b]) expect(editorDoc(replica)).toEqual(doc);
      expect(ids(doc.blocks[0]!.children!)).toEqual(["s2", "q0"]);
    }
  });
});

describe("text lengths after a block is created and edited in one local transaction", () => {
  it.each([[1, 2], [2, 1]])("a peer's concurrent re-insert of the same id replaces the right length (client ids %i/%i)", (first, second) => {
    const net = new Network();
    const a = net.add("a", first);
    const b = net.add("b", second);
    a.edit([{ type: "insert_block", parentId: null, index: 0, block: p("x", "abc") }, { type: "insert_block", parentId: null, index: 1, block: p("y") }]);
    net.settle();
    a.edit([{ type: "remove_block", blockId: "x" }]);
    b.edit([{ type: "remove_block", blockId: "x" }]);
    net.settle();
    // Undo batch on A: re-insert x and edit it in the same transaction.
    a.edit([
      { type: "insert_block", parentId: null, index: 0, block: p("x", "abchello") },
      { type: "remove_inline", blockId: "x", offset: 0, length: 3 },
    ]);
    b.edit([{ type: "insert_block", parentId: null, index: 0, block: p("x", "zz") }]);
    net.settle();
    const doc = storedDoc(a);
    for (const replica of [a, b]) {
      expect(storedDoc(replica)).toEqual(doc);
      expect(editorDoc(replica)).toEqual(doc);
    }
  });
});

describe("a split delivered before the merge it was made after", () => {
  // Yjs deletions carry no dependencies, so a reordering network can deliver B's split before
  // B's earlier merge. See LAYOUT.md, Known limits: text order is not guaranteed then, but every
  // character survives once and replicas converge. Over one ordered connection the order holds.
  const setup = (inOrder: boolean): string => {
    const net = new Network();
    const r0 = net.add("r0", 1);
    const r1 = net.add("r1", 2);
    r0.edit([p("p0", "abcdefgh"), p("p1", "ijklmnop"), p("p2", "qrstuvwx")].map((block, index) => ({ type: "insert_block" as const, parentId: null, index, block })));
    net.settle();
    r1.edit([{ type: "merge_block", blockId: "p1", intoBlockId: "p0" }]);
    r0.edit([{ type: "insert_inline", blockId: "p2", offset: 0, inlines: [{ text: "X" }] }]);
    r1.edit([{ type: "split_block", blockId: "p0", offset: 9, newBlockId: "n0" }]);
    r0.edit([{ type: "insert_inline", blockId: "p0", offset: 0, inlines: [{ text: "DC" }] }]);
    // r1's split reaches r0 first, or (in order) r1's merge does.
    const toR0 = net.inFlight.filter((message) => message.to === r0);
    net.deliver(net.inFlight.indexOf((inOrder ? toR0[0] : toR0.at(-1))!));
    // In order r0 has the merge, so p1 is gone; out of order it has only the split, so p1 is still shown.
    expect(editorDoc(r0).blocks.some((block) => block.id === "p1")).toBe(!inOrder);
    r0.edit([{ type: "merge_block", blockId: "p2", intoBlockId: inOrder ? "p0" : "p1" }]);
    net.settle();
    const doc = storedDoc(r0);
    for (const replica of [r0, r1]) {
      expect(storedDoc(replica)).toEqual(doc);
      expect(editorDoc(replica)).toEqual(doc);
    }
    return doc.blocks.map(text).join("");
  };

  it("in order: the text keeps its reading order", () => {
    expect(setup(true)).toBe("DCabcdefghijklmnopXqrstuvwx");
  });

  it("out of order: replicas converge and every character survives once, out of reading order", () => {
    // The documented limit: r0's merge of p2 into p1 copies text past n0. If this changes, update LAYOUT.md.
    expect(setup(false)).toBe("DCabcdefghiXqrstuvwxjklmnop");
  });
});

describe.each(["forward", "backward"] as const)("split-off blocks sort by their text, delivered %s", (order) => {
  it("a merge on one side and a split after the join on the other keep reading order (#145)", () => {
    const { doc } = concurrently(
      [p("p1", "ijkl"), p("p2", "qrst")],
      [
        [
          { type: "merge_block", blockId: "p2", intoBlockId: "p1" },
          { type: "split_block", blockId: "p1", offset: 5, newBlockId: "n0" },
        ],
        [{ type: "split_block", blockId: "p2", offset: 0, newBlockId: "n1" }],
      ],
      order,
    );
    expect(doc.blocks.map(text).join("|")).toBe("ijkl|q|rst");
  });

  it("moving the block a split-off block took its key from leaves the split-off block where it was", () => {
    const { doc, replicas } = concurrently(
      [p("a", "a"), p("b", "bc"), p("z", "z")],
      [[{ type: "split_block", blockId: "b", offset: 1, newBlockId: "c" }, { type: "move_block", blockId: "b", parentId: null, index: 3 }], []],
      order,
    );
    expect(ids(doc.blocks)).toEqual(["a", "c", "z", "b"]);
    // It keeps its key as its own, so it no longer follows the moved block.
    expect(replicas[0]!.ydoc.getMap<Map<string, unknown>>("blocks").get("c")!.get("sortsByText")).toBeUndefined();
  });

  it("merging the block a split-off block took its key from keeps the split-off block in place", () => {
    const { doc } = concurrently(
      [p("a", "a"), p("b", "bc"), p("z", "z")],
      [[{ type: "split_block", blockId: "b", offset: 1, newBlockId: "c" }, { type: "move_block", blockId: "z", parentId: null, index: 2 }, { type: "merge_block", blockId: "b", intoBlockId: "a" }], []],
      order,
    );
    expect(ids(doc.blocks)).toEqual(["a", "z", "c"]);
  });
});

describe("a set_block that only changes the block suggestion (#540)", () => {
  const suggestion = { kind: "insert", suggestion: "s1", author: { kind: "user", id: "ann" } } as const;

  it.each([
    [1, 2],
    [2, 1],
  ])("leaves a peer's concurrent type change in place, and the type change leaves the suggestion (client ids %i and %i)", (markerClient, typeClient) => {
    const net = new Network();
    const marker = net.add("marker", markerClient);
    const typer = net.add("typer", typeClient);
    marker.edit([{ type: "insert_block", parentId: null, index: 0, block: p("x", "hi") }]);
    net.settle();
    marker.edit([{ type: "set_block", blockId: "x", suggestion }]);
    typer.edit([{ type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 2 } }]);
    net.settle();
    for (const replica of [marker, typer]) {
      expect(storedDoc(replica).blocks[0]).toMatchObject({ id: "x", type: "heading", attrs: { level: 2 }, suggestion });
      expect(editorDoc(replica)).toEqual(storedDoc(replica));
    }
  });

  it.each([
    [1, 2],
    [2, 1],
  ])("clearing it leaves a peer's concurrent type change in place, and the type change doesn't bring it back (client ids %i and %i)", (markerClient, typeClient) => {
    const net = new Network();
    const marker = net.add("marker", markerClient);
    const typer = net.add("typer", typeClient);
    marker.edit([{ type: "insert_block", parentId: null, index: 0, block: { ...p("x", "hi"), suggestion } }]);
    net.settle();
    marker.edit([{ type: "set_block", blockId: "x", suggestion: null }]);
    typer.edit([{ type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 2 } }]);
    net.settle();
    for (const replica of [marker, typer]) {
      expect(storedDoc(replica).blocks[0]).toEqual({ id: "x", type: "heading", attrs: { level: 2 }, content: [{ text: "hi" }] });
      expect(editorDoc(replica)).toEqual(storedDoc(replica));
    }
  });
});
