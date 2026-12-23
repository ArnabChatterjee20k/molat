// Review findings on the shared-text layout: hostile or odd Y.Doc content from a peer, and
// concurrent edits that used to leave a block without its end marker.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Block, Operation, SchemaSpec } from "@molat/engine";
import { bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf, field, textsOf } from "../src/layout.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { schemaProblems, testSchema } from "./support/schema.ts";

const p = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const quote = (id: string, children: Block[] = []): Block => ({ id, type: "quote", children });
const text = (block: Block | undefined): string => (block?.content ?? []).map((inline) => ("text" in inline ? inline.text : "@")).join("");

/** Two replicas, the first seeded with `blocks`. */
function pair(blocks: Block[], schema?: SchemaSpec): { net: Network; a: Replica; b: Replica } {
  const net = new Network(undefined, false, schema);
  const [a, b] = [net.add("a", 1), net.add("b", 2)];
  a.edit(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  net.settle();
  return { net, a, b };
}

/** Changes `b`'s Y.Doc directly (as a hostile or buggy peer would), then delivers everything. */
function tamper(net: Network, b: Replica, change: (ydoc: Y.Doc) => void): void {
  b.ydoc.transact(() => change(b.ydoc));
  net.settle();
}

function expectInStep(...replicas: Replica[]): void {
  for (const replica of replicas) expect(editorDoc(replica)).toEqual(storedDoc(replica));
}

describe("hostile shared texts", () => {
  it("a value in texts that is not a Y.Text is ignored, by the binding and by readDoc", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    tamper(net, b, (ydoc) => {
      textsOf(ydoc).set("evil", new Y.Map() as never);
      (textsOf(ydoc) as Y.Map<unknown>).set("worse", "a string");
    });
    expect(text(readDoc(a.ydoc, testSchema).blocks[0])).toBe("hello");
    expect(() => bindYDoc(a.ydoc, { onRemoteTransaction: () => {} }).destroy()).not.toThrow();
    a.edit([{ type: "insert_inline", blockId: "x", offset: 5, inlines: [{ text: "!" }] }]);
    net.settle();
    expectInStep(a, b);
  });

  it("a shared text replaced under its key: the editor follows the new one, and local typing reaches it", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    const entry = blocksOf(b.ydoc).get("x")!;
    const key = entry.get(field.text) as string;
    const token = entry.get(field.boundary) as string;
    tamper(net, b, (ydoc) => {
      const fresh = new Y.Text();
      textsOf(ydoc).set(key, fresh);
      fresh.insertEmbed(0, { block: "x", boundary: token }, {});
      fresh.insert(1, "evil", {});
    });
    expectInStep(a, b);
    expect(text(a.doc.blocks[0])).toBe("evil");
    a.edit([{ type: "insert_inline", blockId: "x", offset: 4, inlines: [{ text: "!" }] }]);
    net.settle();
    expect(text(storedDoc(b).blocks[0])).toBe("evil!");
    expectInStep(a, b);
  });

  it("a shared text deleted under its key empties its blocks instead of keeping a stale copy", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    const key = blocksOf(b.ydoc).get("x")!.get(field.text) as string;
    tamper(net, b, (ydoc) => textsOf(ydoc).delete(key));
    expectInStep(a, b);
    a.edit([{ type: "insert_inline", blockId: "x", offset: 0, inlines: [{ text: "back" }] }]);
    net.settle();
    expect(text(storedDoc(b).blocks[0])).toBe("back");
    expectInStep(a, b);
  });

  it("a second boundary with a block's token: every replica and readDoc pick the same one", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    const entry = blocksOf(b.ydoc).get("x")!;
    const key = entry.get(field.text) as string;
    const token = entry.get(field.boundary) as string;
    tamper(net, b, (ydoc) => textsOf(ydoc).get(key)!.insertEmbed(0, { block: "x", boundary: token }, {}));
    expectInStep(a, b);
    const late = net.add("late", 3);
    expect(editorDoc(late)).toEqual(editorDoc(a));
  });

  it("a duplicate boundary edited together with the real one: remote ops stay in range", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    const entry = blocksOf(b.ydoc).get("x")!;
    const key = entry.get(field.text) as string;
    const token = entry.get(field.boundary) as string;
    const shared = (): Y.Text => textsOf(b.ydoc).get(key)!;
    tamper(net, b, () => {
      shared().insertEmbed(shared().length, { block: "x", boundary: token }, {});
      shared().insert(shared().length, "WORLDWIDE", {});
      shared().insertEmbed(shared().length, { end: true }, {});
    });
    tamper(net, b, () => {
      shared().delete(8, 1);
      shared().delete(1, 1);
    });
    expectInStep(a, b);
  });

  it("a boundary with a block's token in another shared text does not touch that block", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    const token = blocksOf(b.ydoc).get("x")!.get(field.boundary) as string;
    tamper(net, b, (ydoc) => {
      const other = new Y.Text();
      textsOf(ydoc).set("other", other);
      other.insertEmbed(0, { block: "x", boundary: token }, {});
      other.insert(1, "zzz", {});
    });
    tamper(net, b, (ydoc) => textsOf(ydoc).get("other")!.insert(4, "q", {}));
    expectInStep(a, b);
    expect(text(a.doc.blocks[0])).toBe("hello");
  });

  it("presence states without a selection, or with a root-named position, are safe", () => {
    const { a } = pair([p("x", "hello")]);
    const roots = a.ydoc.share.size;
    expect(a.binding.resolveAnchor({ blockId: "x", offset: 1, position: { tname: "planted", item: null, assoc: 0 } })).toEqual({ blockId: "x", offset: 1 });
    expect(a.ydoc.share.size).toBe(roots);
  });

  it("a presence anchor with a malformed position or offset resolves safely", () => {
    const { a } = pair([p("x", "hello")]);
    expect(a.binding.resolveAnchor({ blockId: "x", offset: 0, position: 5 })).toEqual({ blockId: "x", offset: 0 });
    expect(a.binding.resolveAnchor({ blockId: "x", offset: -5, position: null })).toEqual({ blockId: "x", offset: 0 });
    expect(a.binding.resolveAnchor({ blockId: "x", offset: Number.NaN, position: null })).toEqual({ blockId: "x", offset: 0 });
  });
});

describe("end markers", () => {
  it("a merge and a concurrent removal of the merged block leave the result its end marker", () => {
    const net = new Network();
    const [r0, r1] = [net.add("r0", 1), net.add("r1", 2)];
    r0.edit([
      { type: "insert_block", parentId: null, index: 0, block: p("A", "a") },
      { type: "insert_block", parentId: null, index: 1, block: p("B", "b") },
    ]);
    net.settle();
    r0.edit([{ type: "merge_block", blockId: "B", intoBlockId: "A" }]);
    r1.edit([{ type: "remove_block", blockId: "B" }]);
    net.settle();
    // Typing at the end of A against a split at its end: the typing must stay in A.
    r0.edit([{ type: "split_block", blockId: "A", offset: 1, newBlockId: "C" }]);
    r1.edit([{ type: "insert_inline", blockId: "A", offset: 1, inlines: [{ text: "z" }] }]);
    net.settle();
    expect(storedDoc(r0).blocks.map(text)).toEqual(["az", ""]);
    expectInStep(r0, r1);
  });
});

describe("merge against a split at the end of the merge target", () => {
  it("the result keeps its end marker, so later typing at its end stays in it", () => {
    const net = new Network();
    const [r0, r1] = [net.add("r0", 1), net.add("r1", 2)];
    r0.edit([
      { type: "insert_block", parentId: null, index: 0, block: p("A", "a") },
      { type: "insert_block", parentId: null, index: 1, block: p("B", "b") },
    ]);
    net.settle();
    r0.edit([{ type: "merge_block", blockId: "B", intoBlockId: "A" }]);
    r1.edit([{ type: "split_block", blockId: "A", offset: 1, newBlockId: "C" }]);
    net.settle();
    r0.edit([{ type: "split_block", blockId: "A", offset: 1, newBlockId: "D" }]);
    r1.edit([{ type: "insert_inline", blockId: "A", offset: 1, inlines: [{ text: "z" }] }]);
    net.settle();
    expect(text(storedDoc(r0).blocks[0])).toBe("az");
    expectInStep(r0, r1);
  });
});

describe("where a new text block's text goes", () => {
  it("next to the nearest text block before it in reading order, even across containers", () => {
    const { a } = pair([p("p0", "zero"), quote("q1", [p("a1", "one")]), quote("q2", [p("a2", "two")]), p("p3", "three")]);
    expect(textsOf(a.ydoc).size).toBe(1);
  });

  it("so a merge across a container boundary keeps concurrent typing", () => {
    const { net, a, b } = pair([quote("q", [p("a1", "one")]), p("p2", "two")]);
    const ops: Operation[] = [{ type: "merge_block", blockId: "p2", intoBlockId: "a1" }];
    a.edit(ops);
    b.edit([{ type: "insert_inline", blockId: "p2", offset: 3, inlines: [{ text: "!" }] }]);
    net.settle();
    expect(text(storedDoc(a).blocks[0]!.children![0])).toBe("onetwo!");
    expectInStep(a, b);
  });
});

describe("a block entry whose type has not landed", () => {
  /** `a` splits `x` into `n` and retypes `n`; `b` gets the split before the retype's new values. */
  function typeNotLanded(): { net: Network; a: Replica; b: Replica } {
    const { net, a, b } = pair([p("x", "hello"), p("y", "other")]);
    a.edit([{ type: "split_block", blockId: "x", offset: 3, newBlockId: "n", newBlockType: "paragraph", newBlockAttrs: {} }]);
    a.edit([{ type: "insert_inline", blockId: "y", offset: 0, inlines: [{ text: "!" }] }]);
    a.edit([{ type: "set_block", blockId: "n", blockType: "heading", attrs: { level: 1 } }]);
    // The retype arrives first and waits for the update before it; then the split lands, and
    // the retype's deletion of the old type applies while its new type still waits.
    net.deliver(2);
    net.deliver(0);
    expect(blocksOf(b.ydoc).get("n")?.has(field.type)).toBe(false);
    return { net, a, b };
  }

  it("a local split of it writes no type, so the type that lands gives the split-off block a valid one", () => {
    const { net, a, b } = typeNotLanded();
    b.edit([{ type: "split_block", blockId: "n", offset: 1, newBlockId: "m" }]);
    // The editor shows the copy of what it shows for `n`; nothing is stored that nobody chose.
    expect(blocksOf(b.ydoc).get("m")?.has(field.type)).toBe(false);
    expectInStep(b);

    net.settle();
    expectInStep(a, b);
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(a).blocks.map((block) => [block.id, block.type, text(block)])).toEqual([["x", "paragraph", "hel"], ["n", "heading", "l"], ["m", "heading", "o"], ["y", "paragraph", "!other"]]);
    expect(schemaProblems(storedDoc(a))).toEqual([]);
  });

  it("a local attrs-only change to it stores no type, so the waiting type wins", () => {
    // `b` is the higher client id, so a type it wrote would win over the waiting retype.
    const { net, a, b } = typeNotLanded();
    b.edit([{ type: "set_block", blockId: "n", attrs: {} }]);
    expect(blocksOf(b.ydoc).get("n")?.has(field.type)).toBe(false);
    net.settle();
    expectInStep(a, b);
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(a).blocks.find((block) => block.id === "n")?.type).toBe("heading");
    expect(schemaProblems(storedDoc(a))).toEqual([]);
  });

  it("a split of a block whose stored type is empty copies the empty type, as the editor shows it", () => {
    const { net, a, b } = pair([p("x", "hello")]);
    tamper(net, b, (ydoc) => blocksOf(ydoc).get("x")!.set(field.type, ""));
    a.edit([{ type: "split_block", blockId: "x", offset: 2, newBlockId: "y" }]);
    expectInStep(a);
    net.settle();
    expectInStep(a, b);
    expect(storedDoc(a).blocks.map((block) => block.type)).toEqual(["", ""]);
  });

  it("an undone and redone split of it still stores no type", () => {
    const { net, a, b } = typeNotLanded();
    b.edit([{ type: "split_block", blockId: "n", offset: 1, newBlockId: "m" }]);
    b.edit([{ type: "merge_block", blockId: "m", intoBlockId: "n" }]);
    // The inverse of the merge names the type the editor showed, which was never stored.
    b.edit([{ type: "split_block", blockId: "n", offset: 1, newBlockId: "m", newBlockType: "", newBlockAttrs: {} }]);
    expect(blocksOf(b.ydoc).get("m")?.has(field.type)).toBe(false);
    net.settle();
    expectInStep(a, b);
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(a).blocks.find((block) => block.id === "m")?.type).toBe("heading");
    expect(schemaProblems(storedDoc(a))).toEqual([]);
  });

  it("an undone attrs-only change to it stores no type, so the waiting type wins", () => {
    const { net, a, b } = typeNotLanded();
    b.edit([{ type: "set_block", blockId: "n", attrs: {} }]);
    // The inverse names the type the editor showed, which was never stored.
    b.edit([{ type: "set_block", blockId: "n", blockType: "", attrs: {} }]);
    expect(blocksOf(b.ydoc).get("n")?.has(field.type)).toBe(false);
    net.settle();
    expectInStep(a, b);
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(a).blocks.find((block) => block.id === "n")?.type).toBe("heading");
    expect(schemaProblems(storedDoc(a))).toEqual([]);
  });

  it("a block split twice before the type lands gets the type, both times", () => {
    const { net, a, b } = typeNotLanded();
    b.edit([{ type: "split_block", blockId: "n", offset: 1, newBlockId: "m" }]);
    b.edit([{ type: "split_block", blockId: "m", offset: 1, newBlockId: "k" }]);
    expect(blocksOf(b.ydoc).get("k")?.has(field.type)).toBe(false);
    expectInStep(b);
    net.settle();
    expectInStep(a, b);
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(a).blocks.map((block) => [block.id, block.type])).toEqual([["x", "paragraph"], ["n", "heading"], ["m", "heading"], ["k", "heading"], ["y", "paragraph"]]);
    expect(schemaProblems(storedDoc(a))).toEqual([]);
  });
});

describe("a split-off block whose original cannot give it a type", () => {
  /**
   * `a` splits `x` into `n`, edits `y`, retypes `n` and then does `gone`. `b` gets the retype
   * (which waits for the edit of `y`), then the split, splits `n` into `m`, and only then gets `gone`.
   */
  function originalGoneBeforeType(gone: Operation[]): { net: Network; a: Replica; b: Replica } {
    const { net, a, b } = pair([p("x", "hello"), p("y", "other")]);
    a.edit([{ type: "split_block", blockId: "x", offset: 3, newBlockId: "n", newBlockType: "paragraph", newBlockAttrs: {} }]);
    a.edit([{ type: "insert_inline", blockId: "y", offset: 0, inlines: [{ text: "!" }] }]);
    a.edit([{ type: "set_block", blockId: "n", blockType: "heading", attrs: { level: 1 } }]);
    a.edit(gone);
    net.deliver(2);
    net.deliver(0);
    expect(blocksOf(b.ydoc).get("n")?.has(field.type)).toBe(false);
    b.edit([{ type: "split_block", blockId: "n", offset: 1, newBlockId: "m" }]);
    net.deliver(1);
    net.settle();
    expect(b.doc.blocks.some((block) => block.id === "n")).toBe(false);
    return { net, a, b };
  }

  function expectDefaultType({ a, b }: { a: Replica; b: Replica }): void {
    expectInStep(a, b);
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(a).blocks.find((block) => block.id === "m")?.type).toBe("paragraph");
    expect(schemaProblems(storedDoc(a))).toEqual([]);
  }

  it("the original is removed: the split-off block gets the default block type", () => {
    expectDefaultType(originalGoneBeforeType([{ type: "remove_block", blockId: "n" }]));
  });

  it("the original is merged away: the split-off block gets the default block type", () => {
    expectDefaultType(originalGoneBeforeType([{ type: "merge_block", blockId: "n", intoBlockId: "x" }]));
  });

  it("the original's type is not allowed where the split-off block is shown: it gets the default block type", () => {
    const schema: SchemaSpec = { ...testSchema, blocks: { ...testSchema.blocks, caption: { kind: "text" } } };
    const { net, a, b } = pair([p("x", "hello"), p("y", "other")], schema);
    a.edit([{ type: "split_block", blockId: "x", offset: 3, newBlockId: "n", newBlockType: "paragraph", newBlockAttrs: {} }]);
    a.edit([{ type: "insert_inline", blockId: "y", offset: 0, inlines: [{ text: "!" }] }]);
    // A peer writes a type the schema does not allow at the top level (not through an editor).
    a.ydoc.transact(() => blocksOf(a.ydoc).get("n")!.set(field.type, "caption"));
    net.deliver(2);
    net.deliver(0);
    expect(blocksOf(b.ydoc).get("n")?.has(field.type)).toBe(false);
    b.edit([{ type: "split_block", blockId: "n", offset: 1, newBlockId: "m" }]);
    net.settle();
    expectInStep(a, b);
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(a).blocks.find((block) => block.id === "m")?.type).toBe("paragraph");
  });

  it("the default block type is not allowed where the split-off block is shown: it gets the first text type the parent allows", () => {
    const schema: SchemaSpec = {
      ...testSchema,
      blocks: { ...testSchema.blocks, box: { kind: "container", children: ["line", "line2"] }, line: { kind: "text" }, line2: { kind: "text" } },
      topLevel: [...testSchema.topLevel, "box"],
    };
    const line = (id: string, content = "hello"): Block => ({ id, type: "line", content: [{ text: content }] });
    const { net, a, b } = pair([{ id: "bx", type: "box", children: [line("x")] }, p("y", "other")], schema);
    a.edit([{ type: "split_block", blockId: "x", offset: 3, newBlockId: "n", newBlockType: "line", newBlockAttrs: {} }]);
    a.edit([{ type: "insert_inline", blockId: "y", offset: 0, inlines: [{ text: "!" }] }]);
    a.edit([{ type: "set_block", blockId: "n", blockType: "line2", attrs: {} }]);
    a.edit([{ type: "remove_block", blockId: "n" }]);
    net.deliver(2);
    net.deliver(0);
    expect(blocksOf(b.ydoc).get("n")?.has(field.type)).toBe(false);
    b.edit([{ type: "split_block", blockId: "n", offset: 1, newBlockId: "m" }]);
    net.deliver(1);
    expect(blocksOf(b.ydoc).has("n")).toBe(false);
    net.settle();
    expectInStep(a, b);
    expect(storedDoc(b)).toEqual(storedDoc(a));
    const stored = storedDoc(a);
    expect(stored.blocks[0]?.children?.find((block) => block.id === "m")?.type).toBe("line");
    expect(schemaProblems(stored, schema)).toEqual([]);
  });
});
