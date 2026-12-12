// Review findings on the shared-text layout: hostile or odd Y.Doc content from a peer, and
// concurrent edits that used to leave a block without its end marker.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Block, Operation } from "@molat/engine";
import { bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf, field, textsOf } from "../src/layout.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { testSchema } from "./support/schema.ts";

const p = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const quote = (id: string, children: Block[] = []): Block => ({ id, type: "quote", children });
const text = (block: Block | undefined): string => (block?.content ?? []).map((inline) => ("text" in inline ? inline.text : "@")).join("");

/** Two replicas, the first seeded with `blocks`. */
function pair(blocks: Block[]): { net: Network; a: Replica; b: Replica } {
  const net = new Network();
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
