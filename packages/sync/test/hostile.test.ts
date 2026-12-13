// Review findings on the shared-text layout: hostile or odd Y.Doc content from a peer, and
// concurrent edits that used to leave a block without its end marker.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, defaultSchema, defaultSchemaSpec, findBlock, validateDoc, type Block, type Operation } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf, field, textsOf } from "../src/layout.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { schemaProblems, testSchema } from "./support/schema.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";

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

describe("a block entry without a type", () => {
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

  it("shows the schema's default type while its type has not landed, so a local split copies a valid type", () => {
    const { net, a, b } = typeNotLanded();
    expect(storedDoc(b).blocks.map((block) => [block.id, block.type, text(block)])).toEqual([["x", "paragraph", "hel"], ["n", "paragraph", "lo"], ["y", "paragraph", "other"]]);
    expectInStep(b);
    b.edit([{ type: "split_block", blockId: "n", offset: 1, newBlockId: "m" }]);

    net.settle();
    expectInStep(a, b);
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(a).blocks.map((block) => [block.id, block.type, text(block)])).toEqual([["x", "paragraph", "hel"], ["n", "heading", "l"], ["m", "paragraph", "o"], ["y", "paragraph", "!other"]]);
    expect(schemaProblems(storedDoc(a))).toEqual([]);
  });

  it("a merge across it while its type has not landed keeps its text on every replica", () => {
    const { net, a, b } = typeNotLanded();
    b.edit([{ type: "merge_block", blockId: "y", intoBlockId: "x" }]);
    expectInStep(b);

    net.settle();
    expectInStep(a, b);
    expect(storedDoc(b)).toEqual(storedDoc(a));
    const n = storedDoc(a).blocks.find((block) => block.id === "n");
    expect([n?.type, text(n)]).toEqual(["heading", "lo"]);
    // `n` sits between `x` and `y`, so `y`'s text is copied rather than joined, and the "!" typed
    // into `y` meanwhile goes with `y`, the same as on main.
    expect(storedDoc(a).blocks.map(text).join("|")).toBe("helother|lo");
  });

  it("an attrs-only change while its type has not landed does not store a type nobody chose", () => {
    // `b` is the higher client id, so a type it wrote would win over the waiting retype.
    const { net, a, b } = typeNotLanded();
    b.edit([{ type: "set_block", blockId: "n", attrs: {} }]);
    net.settle();
    expectInStep(a, b);
    expect(storedDoc(b)).toEqual(storedDoc(a));
    expect(storedDoc(a).blocks.find((block) => block.id === "n")?.type).toBe("heading");
    expect(schemaProblems(storedDoc(a))).toEqual([]);
  });

  it("a shown list item keeps its type while a peer's change to it waits, so the editor accepts every remote change", () => {
    const peerDoc = new Y.Doc();
    peerDoc.clientID = 1;
    const ownDoc = new Y.Doc();
    ownDoc.clientID = 2;
    const peer = bindYDoc(peerDoc, { schema: defaultSchemaSpec, onRemoteTransaction: () => {} });
    peer.applyOperations([
      { type: "insert_block", parentId: null, index: 0, block: { id: "l", type: "task_list", children: [{ id: "t", type: "task_item", attrs: { checked: false }, children: [{ id: "k", type: "paragraph", content: [{ text: "kid" }] }] }] } },
    ]);
    Y.applyUpdate(ownDoc, Y.encodeStateAsUpdate(peerDoc));
    const editor = createEditor({ doc: readDoc(ownDoc, defaultSchemaSpec) });
    const refused: string[] = [];
    const binding = bindEditor(ownDoc, editor, { schema: defaultSchemaSpec, onRemoteRefused: (error) => refused.push(`${error.code}: ${error.message}`) });
    const updates: Uint8Array[] = [];
    peerDoc.on("update", (update: Uint8Array) => updates.push(update));
    peer.applyOperations([{ type: "insert_inline", blockId: "k", offset: 3, inlines: [{ text: "!" }] }]);
    peer.applyOperations([{ type: "set_block", blockId: "t", attrs: { checked: true } }]);

    Y.applyUpdate(ownDoc, updates[1]!);
    expect(blocksOf(ownDoc).get("t")?.has(field.type)).toBe(false);
    expect(findBlock(editor.doc, "t")?.type).toBe("task_item");
    Y.applyUpdate(ownDoc, updates[0]!);
    expect(refused).toEqual([]);
    expect(findBlock(editor.doc, "t")).toMatchObject({ type: "task_item", attrs: { checked: true } });
    expect(readDoc(ownDoc, defaultSchemaSpec)).toEqual(editor.doc);
    binding.destroy();
    peer.destroy();
  });

  it("a child's inferred type follows its parent's type when that lands, so the editor accepts every remote change", () => {
    const peerDoc = new Y.Doc();
    peerDoc.clientID = 1;
    const ownDoc = new Y.Doc();
    ownDoc.clientID = 2;
    const peer = bindYDoc(peerDoc, { schema: defaultSchemaSpec, onRemoteTransaction: () => {} });
    const updates: Uint8Array[] = [];
    peerDoc.on("update", (update: Uint8Array) => updates.push(update));
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "z", type: "paragraph", content: [{ text: "z" }] } }]);
    Y.applyUpdate(ownDoc, updates[0]!);
    const editor = createEditor({ doc: readDoc(ownDoc, defaultSchemaSpec) });
    const refused: string[] = [];
    const binding = bindEditor(ownDoc, editor, { schema: defaultSchemaSpec, onRemoteRefused: (error) => refused.push(`${error.code}: ${error.message}`) });
    peer.applyOperations([
      { type: "insert_block", parentId: null, index: 1, block: { id: "l", type: "task_list", children: [{ id: "t", type: "task_item", attrs: { checked: false }, children: [{ id: "k", type: "paragraph", content: [{ text: "kid" }] }] }] } },
    ]);
    peer.applyOperations([{ type: "insert_inline", blockId: "z", offset: 1, inlines: [{ text: "a" }] }]);
    peer.applyOperations([{ type: "set_block", blockId: "l", attrs: {} }]);
    peer.applyOperations([{ type: "insert_inline", blockId: "z", offset: 2, inlines: [{ text: "b" }] }]);
    peer.applyOperations([{ type: "set_block", blockId: "t", attrs: { checked: true } }]);

    // Both retypes wait; the insert lands with `l` and `t` typeless; then `l`'s type lands, then `t`'s.
    for (const i of [3, 5, 1, 2, 4]) {
      Y.applyUpdate(ownDoc, updates[i]!);
      expect(editor.doc).toEqual(readDoc(ownDoc, defaultSchemaSpec));
    }
    expect(refused).toEqual([]);
    expect(editor.doc.blocks.map((block) => [block.type, block.children?.map((child) => child.type)])).toEqual([["paragraph", undefined], ["task_list", ["task_item"]]]);
    expect(findBlock(editor.doc, "t")?.attrs).toEqual({ checked: true });
    binding.destroy();
    peer.destroy();
  });

  it("a typeless container's inferred type allows its typed children, so the editor gets the whole list", () => {
    const peerDoc = new Y.Doc();
    peerDoc.clientID = 1;
    const ownDoc = new Y.Doc();
    ownDoc.clientID = 2;
    const peer = bindYDoc(peerDoc, { schema: defaultSchemaSpec, onRemoteTransaction: () => {} });
    const updates: Uint8Array[] = [];
    peerDoc.on("update", (update: Uint8Array) => updates.push(update));
    peer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "z", type: "paragraph", content: [{ text: "z" }] } }]);
    Y.applyUpdate(ownDoc, updates[0]!);
    const editor = createEditor({ doc: readDoc(ownDoc, defaultSchemaSpec) });
    const refused: string[] = [];
    const binding = bindEditor(ownDoc, editor, { schema: defaultSchemaSpec, onRemoteRefused: (error) => refused.push(`${error.code}: ${error.message}`) });
    peer.applyOperations([
      { type: "insert_block", parentId: null, index: 1, block: { id: "l", type: "task_list", children: [{ id: "t", type: "task_item", attrs: { checked: false }, children: [{ id: "k", type: "paragraph", content: [{ text: "kid" }] }] }] } },
    ]);
    peer.applyOperations([{ type: "insert_inline", blockId: "z", offset: 1, inlines: [{ text: "a" }] }]);
    peer.applyOperations([{ type: "set_block", blockId: "l", attrs: {} }]);

    for (const i of [3, 1, 2]) {
      Y.applyUpdate(ownDoc, updates[i]!);
      const stored = readDoc(ownDoc, defaultSchemaSpec);
      expect(editor.doc).toEqual(stored);
      const checked = validateDoc(stored, defaultSchema);
      expect(checked.ok ? "valid" : checked.error.message).toBe("valid");
    }
    expect(refused).toEqual([]);
    expect(editor.doc.blocks.map((block) => [block.type, block.children?.map((child) => child.type)])).toEqual([["paragraph", undefined], ["task_list", ["task_item"]]]);
    binding.destroy();
    peer.destroy();
  });

  it("a deep chain of typeless containers reads within the time budget", () => {
    const ydoc = new Y.Doc();
    ydoc.transact(() => {
      for (let i = 0; i < 2000; i++) {
        const entry = new Y.Map<unknown>();
        entry.set(field.kind, "container");
        entry.set(field.parent, i === 0 ? null : `b${i - 1}`);
        entry.set(field.order, "a");
        blocksOf(ydoc).set(`b${i}`, entry);
      }
    });
    const read = (): void => {
      readDoc(ydoc, defaultSchemaSpec);
      bindYDoc(ydoc, { schema: defaultSchemaSpec, onRemoteTransaction: () => {} }).destroy();
    };
    read();
    const start = performance.now();
    read();
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
  });

  it("readDoc gives a typeless block a type its parent allows", () => {
    const ydoc = new Y.Doc();
    const writer = bindYDoc(ydoc, { schema: defaultSchemaSpec, onRemoteTransaction: () => {} });
    writer.applyOperations([
      { type: "insert_block", parentId: null, index: 0, block: { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [{ id: "k", type: "paragraph", content: [{ text: "kid" }] }] }] } },
      { type: "insert_block", parentId: null, index: 1, block: { id: "t", type: "task_list", children: [{ id: "ti", type: "task_item", attrs: { checked: true }, children: [{ id: "tk", type: "paragraph", content: [] }] }] } },
    ]);
    writer.destroy();
    ydoc.transact(() => {
      for (const id of ["i", "t", "ti"]) blocksOf(ydoc).get(id)!.delete(field.type);
    });
    const doc = readDoc(ydoc, defaultSchemaSpec);
    expect(doc.blocks.map((block) => [block.type, block.children?.[0]?.type])).toEqual([["bullet_list", "list_item"], ["blockquote", "blockquote"]]);
    const checked = validateDoc(doc, defaultSchema);
    expect(checked.ok ? "valid" : checked.error.message).toBe("valid");
  });

  it("a type deleted from a shown block: the editor, readDoc and a replica joining later keep it and its content in the same tree", () => {
    const { net, a, b } = pair([quote("q", [p("c", "kid")]), p("y", "other")]);
    tamper(net, b, (ydoc) => blocksOf(ydoc).get("q")!.delete(field.type));
    const late = net.add("late", 3);
    expectInStep(a, b, late);
    expect(storedDoc(a)).toEqual(storedDoc(late));
    expect(editorDoc(late)).toEqual(editorDoc(a));
    expect(storedDoc(a).blocks.map((block) => [block.id, block.type])).toEqual([["q", "quote"], ["y", "paragraph"]]);
    expect(text(storedDoc(a).blocks[0]!.children?.[0])).toBe("kid");
  });
});
