import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Block, Doc, Operation } from "@molat/engine";
import { bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf, field, textsOf } from "../src/layout.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { applyOperations, canonicalDoc } from "./support/reference-applier.ts";
import { schemaProblems, testSchema } from "./support/schema.ts";

const p = (id: string, text = "", extra: Partial<Block> = {}): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [], ...extra });
const quote = (id: string, children: Block[]): Block => ({ id, type: "quote", children });

function seeded(blocks: Block[]): { net: Network; a: Replica; b: Replica } {
  const net = new Network();
  const a = net.add("a", 1);
  const b = net.add("b", 2);
  a.edit(blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
  net.settle();
  b.received.length = 0;
  return { net, a, b };
}

/** Applies ops on `a`, syncs, and checks every copy of the document agrees. */
function expectInStep(net: Network, a: Replica, b: Replica, ops: Operation[]): Doc {
  a.edit(ops);
  net.settle();
  const expected = editorDoc(a);
  expect(storedDoc(a)).toEqual(expected);
  expect(storedDoc(b)).toEqual(expected);
  expect(editorDoc(b)).toEqual(expected);
  expect(schemaProblems(expected)).toEqual([]);
  return expected;
}

describe("local operations reach the other replica", () => {
  it("seeds a document with nested blocks, attrs, marks and atoms", () => {
    const blocks: Block[] = [
      { id: "h", type: "heading", attrs: { level: 2 }, content: [{ text: "Title", marks: [{ type: "bold" }] }] },
      quote("q", [p("q1", "inside"), { id: "img", type: "image", attrs: { src: "a.png" } }]),
      { id: "m", type: "paragraph", content: [{ text: "hi " }, { type: "mention", attrs: { id: "u1" } }, { text: "!", marks: [{ type: "link", attrs: { href: "x" } }] }] },
    ];
    const { a, b } = seeded(blocks);
    expect(storedDoc(b)).toEqual(canonicalDoc({ blocks }));
    expect(editorDoc(b)).toEqual(editorDoc(a));
  });

  it("insert_inline and remove_inline become the same text ops on the other side", () => {
    const { net, a, b } = seeded([p("x", "hello")]);
    expectInStep(net, a, b, [{ type: "insert_inline", blockId: "x", offset: 5, inlines: [{ text: " world", marks: [{ type: "italic" }] }] }]);
    expect(b.received.flatMap((t) => t.ops)).toEqual([
      { type: "insert_inline", blockId: "x", offset: 5, inlines: [{ text: " world", marks: [{ type: "italic" }] }] },
    ]);
    b.received.length = 0;
    expectInStep(net, a, b, [{ type: "remove_inline", blockId: "x", offset: 1, length: 3 }]);
    expect(b.received.flatMap((t) => t.ops)).toEqual([{ type: "remove_inline", blockId: "x", offset: 1, length: 3 }]);
    expect(b.received[0]!.addToHistory).toBe(false);
  });

  it("add_mark replaces a same-type mark; remove_mark removes it", () => {
    const { net, a, b } = seeded([p("x", "hello world")]);
    expectInStep(net, a, b, [{ type: "add_mark", blockId: "x", from: 0, to: 5, mark: { type: "link", attrs: { href: "one" } } }]);
    const doc = expectInStep(net, a, b, [{ type: "add_mark", blockId: "x", from: 2, to: 8, mark: { type: "link", attrs: { href: "two" } } }]);
    expect(doc.blocks[0]!.content).toEqual([
      { text: "he", marks: [{ type: "link", attrs: { href: "one" } }] },
      { text: "llo wo", marks: [{ type: "link", attrs: { href: "two" } }] },
      { text: "rld" },
    ]);
    const cleared = expectInStep(net, a, b, [{ type: "remove_mark", blockId: "x", from: 0, to: 11, markType: "link" }]);
    expect(cleared.blocks[0]!.content).toEqual([{ text: "hello world" }]);
  });

  it("overlapping marks stack, and remove_mark with attrs removes only the matching one", () => {
    const { net, a, b } = seeded([p("x", "abcdef")]);
    expectInStep(net, a, b, [
      { type: "add_mark", blockId: "x", from: 0, to: 4, mark: { type: "comment", attrs: { id: "c1" } } },
      { type: "add_mark", blockId: "x", from: 2, to: 6, mark: { type: "comment", attrs: { id: "c2" } } },
    ]);
    expect(editorDoc(b).blocks[0]!.content![1]).toEqual({
      text: "cd",
      marks: [{ type: "comment", attrs: { id: "c1" } }, { type: "comment", attrs: { id: "c2" } }],
    });
    const doc = expectInStep(net, a, b, [{ type: "remove_mark", blockId: "x", from: 0, to: 6, markType: "comment", attrs: { id: "c1" } }]);
    expect(doc.blocks[0]!.content).toEqual([{ text: "ab" }, { text: "cdef", marks: [{ type: "comment", attrs: { id: "c2" } }] }]);
  });

  it("insert_block, move_block and remove_block keep the tree in step", () => {
    const { net, a, b } = seeded([p("x"), quote("q", [p("q1"), p("q2")]), p("y")]);
    expectInStep(net, a, b, [{ type: "insert_block", parentId: "q", index: 1, block: quote("q3", [p("q31", "deep")]) }]);
    expectInStep(net, a, b, [{ type: "move_block", blockId: "y", parentId: "q3", index: 0 }]);
    expectInStep(net, a, b, [{ type: "move_block", blockId: "q1", parentId: "q", index: 2 }]);
    const doc = expectInStep(net, a, b, [{ type: "remove_block", blockId: "q3" }]);
    expect(doc.blocks.map((block) => block.id)).toEqual(["x", "q"]);
    expect(doc.blocks[1]!.children!.map((block) => block.id)).toEqual(["q2", "q1"]);
    expect(blocksOf(b.ydoc).has("q31")).toBe(false);
  });

  it("move_block counts the index after taking the block out", () => {
    const { net, a, b } = seeded([p("a1"), p("a2"), p("a3"), p("a4")]);
    const doc = expectInStep(net, a, b, [{ type: "move_block", blockId: "a1", parentId: null, index: 2 }]);
    expect(doc.blocks.map((block) => block.id)).toEqual(["a2", "a3", "a1", "a4"]);
    expect(b.received.flatMap((t) => t.ops)).toEqual([
      { type: "move_block", blockId: "a1", parentId: null, index: 2, from: { parentId: null, index: 0 } },
    ]);
  });

  it("set_block replaces type and attrs and reports what they were", () => {
    const { net, a, b } = seeded([p("x", "t")]);
    expectInStep(net, a, b, [{ type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 2 } }]);
    expect(b.received.flatMap((t) => t.ops)).toEqual([
      { type: "set_block", blockId: "x", blockType: "heading", attrs: { level: 2 }, previous: { blockType: "paragraph" } },
    ]);
    const doc = expectInStep(net, a, b, [{ type: "set_block", blockId: "x", blockType: "paragraph", attrs: {} }]);
    expect(doc.blocks[0]).toEqual({ id: "x", type: "paragraph", content: [{ text: "t" }] });
  });

  it("split_block and merge_block", () => {
    const { net, a, b } = seeded([{ id: "x", type: "heading", attrs: { level: 3 }, content: [{ text: "hello " }, { text: "world", marks: [{ type: "bold" }] }] }]);
    let doc = expectInStep(net, a, b, [{ type: "split_block", blockId: "x", offset: 8, newBlockId: "y" }]);
    expect(doc.blocks).toEqual([
      { id: "x", type: "heading", attrs: { level: 3 }, content: [{ text: "hello " }, { text: "wo", marks: [{ type: "bold" }] }] },
      { id: "y", type: "heading", attrs: { level: 3 }, content: [{ text: "rld", marks: [{ type: "bold" }] }] },
    ]);
    doc = expectInStep(net, a, b, [{ type: "split_block", blockId: "y", offset: 0, newBlockId: "z", newBlockType: "paragraph", newBlockAttrs: {} }]);
    expect(doc.blocks.map((block) => block.type)).toEqual(["heading", "heading", "paragraph"]);
    doc = expectInStep(net, a, b, [{ type: "merge_block", blockId: "z", intoBlockId: "x" }]);
    expect(doc.blocks.map((block) => block.id)).toEqual(["x", "y"]);
    expect(doc.blocks[0]!.content).toEqual([{ text: "hello " }, { text: "world", marks: [{ type: "bold" }] }]);
  });

  it("an inserted run does not pick up the marks around it", () => {
    const { net, a, b } = seeded([{ id: "x", type: "paragraph", content: [{ text: "bold", marks: [{ type: "bold" }] }] }]);
    const doc = expectInStep(net, a, b, [{ type: "insert_inline", blockId: "x", offset: 2, inlines: [{ text: "--" }] }]);
    expect(doc.blocks[0]!.content).toEqual([
      { text: "bo", marks: [{ type: "bold" }] },
      { text: "--" },
      { text: "ld", marks: [{ type: "bold" }] },
    ]);
  });
});

describe("remote changes", () => {
  it("a remote paste of a container arrives as one insert_block", () => {
    const { net, a, b } = seeded([p("x")]);
    expectInStep(net, a, b, [{ type: "insert_block", parentId: null, index: 1, block: quote("q", [p("q1", "a"), quote("q2", [p("q21", "b")])]) }]);
    const ops = b.received.flatMap((t) => t.ops);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ type: "insert_block", parentId: null, index: 1, block: { id: "q", children: [{ id: "q1" }, { id: "q2", children: [{ id: "q21" }] }] } });
  });

  it("a keystroke in a large document becomes one op without re-reading the document", () => {
    // Bindings only: the test-only reference applier rebuilds whole Docs, so it is left out here.
    const local = new Y.Doc();
    const remote = new Y.Doc();
    local.on("update", (update: Uint8Array) => Y.applyUpdate(remote, update));
    const received: Operation[][] = [];
    const sender = bindYDoc(local, { onRemoteTransaction: () => {} });
    sender.applyOperations(Array.from({ length: 5000 }, (_, i) => ({ type: "insert_block" as const, parentId: null, index: i, block: p(`b${i}`, "some text in a paragraph") })));
    const receiver = bindYDoc(remote, { onRemoteTransaction: (t) => received.push([...t.ops]) });
    const started = performance.now();
    for (let i = 0; i < 1000; i++) sender.applyOperations([{ type: "insert_inline", blockId: "b2500", offset: i, inlines: [{ text: "k" }] }]);
    const perKeystroke = (performance.now() - started) / 1000;
    expect(received).toHaveLength(1000);
    expect(received.every((ops) => ops.length === 1 && ops[0]!.type === "insert_inline")).toBe(true);
    // Generous bound for slow CI machines; a full re-read of 5000 blocks costs several ms each.
    expect(perKeystroke).toBeLessThan(2);
    console.log(`remote keystroke on 5000 blocks: ${perKeystroke.toFixed(3)} ms (encode + apply update + binding)`);
    sender.destroy();
    receiver.destroy();
  });

  it("changes made straight on the Y.Doc (not through a binding) still come out as operations", () => {
    const ydoc = new Y.Doc();
    const seen: Operation[] = [];
    const binding = bindYDoc(ydoc, { onRemoteTransaction: (t) => seen.push(...t.ops) });
    const other = new Y.Doc();
    const otherBinding = bindYDoc(other, { onRemoteTransaction: () => {} });
    otherBinding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: p("x", "hi") }]);
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other));
    expect(seen).toEqual([{ type: "insert_block", parentId: null, index: 0, block: p("x", "hi") }]);
    expect(readDoc(ydoc)).toEqual({ blocks: [p("x", "hi")] });
    binding.destroy();
    otherBinding.destroy();
  });

  it("a block stores type, attrs, kind, parent, order and its boundary as LAYOUT.md says", () => {
    const { a } = seeded([quote("q", [{ id: "h", type: "heading", attrs: { level: 1 }, content: [{ text: "x" }] }])]);
    const entry = blocksOf(a.ydoc).get("h")!;
    expect(entry.get(field.type)).toBe("heading");
    expect(entry.get(field.attrs)).toEqual({ level: 1 });
    expect(entry.get(field.kind)).toBe("text");
    expect(entry.get(field.parent)).toBe("q");
    expect(typeof entry.get(field.order)).toBe("string");
    const token = entry.get(field.boundary);
    expect(typeof token).toBe("string");
    expect(blocksOf(a.ydoc).get("q")!.get(field.parent)).toBe(null);
    expect(blocksOf(a.ydoc).get("q")!.has(field.boundary)).toBe(false);
    // The shared text: the block's boundary, its content, an end marker.
    expect(textsOf(a.ydoc).get(entry.get(field.text) as string)!.toDelta()).toEqual([
      { insert: { block: "h", boundary: token } },
      { insert: "x" },
      { insert: { end: true } },
    ]);
  });
});

describe("mark conflicts", () => {
  it("add_mark removes marks it excludes and marks that exclude it", () => {
    const { net, a, b } = seeded([{ id: "x", type: "paragraph", content: [{ text: "abcd", marks: [{ type: "bold" }, { type: "link", attrs: { href: "h" } }] }] }]);
    const doc = expectInStep(net, a, b, [{ type: "add_mark", blockId: "x", from: 1, to: 3, mark: { type: "code" } }]);
    expect(doc.blocks[0]!.content).toEqual([
      { text: "a", marks: [{ type: "bold" }, { type: "link", attrs: { href: "h" } }] },
      { text: "bc", marks: [{ type: "code" }, { type: "link", attrs: { href: "h" } }] },
      { text: "d", marks: [{ type: "bold" }, { type: "link", attrs: { href: "h" } }] },
    ]);
    const after = expectInStep(net, a, b, [{ type: "add_mark", blockId: "x", from: 0, to: 2, mark: { type: "italic" } }]);
    expect(after.blocks[0]!.content![1]).toEqual({ text: "b", marks: [{ type: "italic" }, { type: "link", attrs: { href: "h" } }] });
  });
});

describe("re-keying next to a block shown at the top level after a cycle", () => {
  it("keeps that block's stored parent, so a later move in its cycle stays in step", () => {
    // Stored state left by two concurrent moves: qa and qb point at each other, and b0 shares qa's key.
    const ydoc = new Y.Doc();
    const blocks = blocksOf(ydoc);
    const entry = (type: string, kind: string, parent: string | null, order: string, text?: string): Y.Map<unknown> => {
      const map = new Y.Map<unknown>();
      map.set(field.type, type);
      map.set(field.attrs, {});
      map.set(field.kind, kind);
      map.set(field.parent, parent);
      map.set(field.order, order);
      if (text !== undefined) {
        const token = `t-${type}-${order}`;
        map.set(field.text, "t0");
        map.set(field.boundary, token);
        const content = new Y.Text();
        textsOf(ydoc).set("t0", content);
        content.applyDelta([{ insert: { block: "b0", boundary: token } }, { insert: text }, { insert: { end: true } }]);
      }
      return map;
    };
    ydoc.transact(() => {
      blocks.set("b0", entry("paragraph", "text", null, "a0", "b"));
      blocks.set("qa", entry("quote", "container", "qb", "a0"));
      blocks.set("qb", entry("quote", "container", "qa", "a0"));
      // Each quote holds an image: a quote with no stored child is not shown (#618).
      blocks.set("ia", entry("image", "atom", "qa", "a1"));
      blocks.set("ib", entry("image", "atom", "qb", "a1"));
    });
    let doc = canonicalDoc(readDoc(ydoc, testSchema));
    expect(doc.blocks.map((block) => block.id)).toEqual(["b0", "qa"]);
    const binding = bindYDoc(ydoc, { schema: testSchema, onRemoteTransaction: () => {} });
    const local = (ops: Operation[]): void => {
      doc = applyOperations(doc, ops, testSchema);
      binding.applyOperations(ops);
    };
    // b0 and qa share key "a0": inserting between them re-keys qa in place.
    local([{ type: "insert_block", parentId: null, index: 1, block: p("between") }]);
    local([{ type: "move_block", blockId: "qb", parentId: null, index: 0 }]);
    expect(canonicalDoc(readDoc(ydoc, testSchema))).toEqual(canonicalDoc(doc));
  });
});
