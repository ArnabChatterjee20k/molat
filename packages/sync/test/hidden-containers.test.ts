// A container whose children are all past MAX_BLOCK_DEPTH is not shown (nor are the containers
// above it that have no other child), so the editor's schema never meets an empty container the
// stored state would force on it. Every reader decides the same way: readDoc, a bound editor
// receiving peer changes, and a replica making local changes.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { createEditor, MAX_BLOCK_DEPTH, type Block, type Doc } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf, createEntry, writePosition } from "../src/layout.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { testSchema } from "./support/schema.ts";

const container = (id: string): Block => ({ id, type: "blockquote", children: [] });
const quote = (id: string): Block => ({ id, type: "quote", children: [] });
/** A block with no children: a quote left with no stored child is not shown (#618), an image is. */
const leaf = (id: string): Block => ({ id, type: "image", attrs: { src: "leaf.png" } });
const paragraph = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });

/** `count` containers `prefix`0…, each inside the one before; the innermost holds `inner`. */
function nested(prefix: string, count: number, inner: Block[]): Block {
  let block: Block = { ...container(`${prefix}${count - 1}`), children: inner };
  for (let i = count - 2; i >= 0; i--) block = { ...container(`${prefix}${i}`), children: [block] };
  return block;
}

/** Every block id the doc shows. Iterative, so it works on any depth. */
function idsOf(doc: Doc): Set<string> {
  const ids = new Set<string>();
  const stack = [...doc.blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    ids.add(block.id);
    stack.push(...(block.children ?? []));
  }
  return ids;
}

/**
 * A bound editor on a chain q0…q101 of blockquotes (each inside the one before). q98 (level 99)
 * holds the paragraphs `leaf` and `extra`; q99 and what is below it are stored but hidden, so q99
 * (level 100, whose only child is past the limit) is not shown. A paragraph `k` sits at the top level.
 */
function boundChain(): { a: Y.Doc; b: Y.Doc; editor: ReturnType<typeof createEditor>; binding: ReturnType<typeof bindEditor> } {
  const { a, b } = connected();
  a.transact(() => {
    const blocks = blocksOf(a);
    for (let i = 0; i < MAX_BLOCK_DEPTH + 2; i++) blocks.set(`q${i}`, createEntry(container(`q${i}`), i === 0 ? null : `q${i - 1}`, "a", undefined));
    blocks.set("leaf", createEntry(paragraph("leaf"), `q${MAX_BLOCK_DEPTH - 2}`, "b", undefined));
    blocks.set("extra", createEntry(paragraph("extra"), `q${MAX_BLOCK_DEPTH - 2}`, "c", undefined));
    blocks.set("k", createEntry(paragraph("k"), null, "b", undefined));
  });
  const editor = createEditor({ doc: readDoc(b) });
  const binding = bindEditor(b, editor);
  expect(idsOf(editor.doc).has(`q${MAX_BLOCK_DEPTH - 1}`)).toBe(false);
  return { a, b, editor, binding };
}

const fromPeer = Symbol("peer");

/** Two Y.Docs that pass every update to each other, as over a connection. */
function connected(): { a: Y.Doc; b: Y.Doc } {
  const a = new Y.Doc();
  const b = new Y.Doc();
  a.clientID = 1;
  b.clientID = 2;
  a.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== fromPeer) Y.applyUpdate(b, update, fromPeer);
  });
  b.on("update", (update: Uint8Array, origin: unknown) => {
    if (origin !== fromPeer) Y.applyUpdate(a, update, fromPeer);
  });
  return { a, b };
}

describe("a container whose children are all past the limit, with the default schema", () => {
  it("is left out of readDoc together with the containers above it that have no other child, and the editor takes the doc", () => {
    const ydoc = new Y.Doc();
    const peer = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
    // b0…b98 nest 99 deep and b98 holds `deep` (level 100); `tail` sits at the top.
    peer.applyOperations([
      { type: "insert_block", parentId: null, index: 0, block: nested("b", MAX_BLOCK_DEPTH - 1, [paragraph("deep")]) },
      { type: "insert_block", parentId: null, index: 1, block: paragraph("tail") },
    ]);
    peer.destroy();
    ydoc.transact(() => {
      const blocks = blocksOf(ydoc);
      // c (level 100) holds only d, which is past the limit. b98 keeps `deep`, so it stays.
      blocks.set("c", createEntry(container("c"), `b${MAX_BLOCK_DEPTH - 2}`, "z", undefined));
      blocks.set("d", createEntry(container("d"), "c", "a", undefined));
      // w0…w100: nothing but a chain, so none of it shows.
      for (let i = 0; i <= MAX_BLOCK_DEPTH; i++) blocks.set(`w${i}`, createEntry(container(`w${i}`), i === 0 ? null : `w${i - 1}`, "m", undefined));
    });

    const doc = readDoc(ydoc);
    const expected = new Set(["deep", "tail", ...Array.from({ length: MAX_BLOCK_DEPTH - 1 }, (_, i) => `b${i}`)]);
    expect(idsOf(doc)).toEqual(expected);
    expect(createEditor({ doc }).doc).toEqual(doc);
  });

  it("a bound editor takes the remote change that hides one, and the one that shows it again", () => {
    const { a, b } = connected();
    const peer = bindYDoc(a, { onRemoteTransaction: () => {} });
    peer.applyOperations([
      { type: "insert_block", parentId: null, index: 0, block: nested("x", 60, [paragraph("px")]) },
      { type: "insert_block", parentId: null, index: 1, block: nested("y", 60, [paragraph("py")]) },
    ]);
    const editor = createEditor({ doc: readDoc(b) });
    const refused: string[] = [];
    const binding = bindEditor(b, editor, { onRemoteRefused: (error) => refused.push(`${error.code}: ${error.message}`) });
    expect(idsOf(editor.doc).has("py")).toBe(true);

    // y0 goes inside x59: y39 sits at level 100 with its only child past the limit, so the whole y chain goes.
    // Written to the Y.Doc directly: a real editor would not make the move, a peer that is not one can.
    a.transact(() => writePosition(blocksOf(a).get("y0")!, "x59", "z"));
    expect(refused).toEqual([]);
    const hidden = idsOf(editor.doc);
    expect([hidden.has("px"), hidden.has("x59"), hidden.has("y0"), hidden.has("y39"), hidden.has("py")]).toEqual([true, true, false, false, false]);
    expect(editor.doc).toEqual(readDoc(b));
    expect(readDoc(a)).toEqual(readDoc(b));

    // Back to the top: the chain and its children show again.
    a.transact(() => writePosition(blocksOf(a).get("y0")!, null, "z"));
    expect(refused).toEqual([]);
    expect(idsOf(editor.doc).has("py")).toBe(true);
    expect(editor.doc).toEqual(readDoc(b));
    expect(readDoc(a)).toEqual(readDoc(b));
    binding.destroy();
    peer.destroy();
  });
});

describe("replicas agree on containers left without shown children", () => {
  function expectInStep(...replicas: Replica[]): void {
    for (const replica of replicas) expect(editorDoc(replica), replica.name).toEqual(storedDoc(replica));
    for (const replica of replicas) expect(editorDoc(replica), replica.name).toEqual(editorDoc(replicas[0]!));
  }

  /**
   * Two replicas sharing q0…q100 quotes (each inside the one before) and the image q101 inside q100,
   * a leaf image `leaf` inside q98 (level 100), and a top-level image `k`. q99 has only children past the limit, so it and the
   * blocks below it are not shown, and q98 is shown for its leaf.
   */
  function sharedChain(withLeaf: boolean): [Replica, Replica, Network] {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    b.ydoc.transact(() => {
      const blocks = blocksOf(b.ydoc);
      for (let i = 0; i < MAX_BLOCK_DEPTH + 2; i++) {
        blocks.set(`q${i}`, createEntry((i === MAX_BLOCK_DEPTH + 1 ? leaf : quote)(`q${i}`), i === 0 ? null : `q${i - 1}`, "a", undefined));
      }
      if (withLeaf) blocks.set("leaf", createEntry(leaf("leaf"), `q${MAX_BLOCK_DEPTH - 2}`, "b", undefined));
      blocks.set("k", createEntry(leaf("k"), null, "b", undefined));
    });
    net.settle();
    return [a, b, net];
  }

  it("starts with the deepest shown quote holding its leaf", () => {
    const [a, b] = sharedChain(true);
    expectInStep(a, b);
    expect([a.binding.isShown("leaf"), a.binding.isShown(`q${MAX_BLOCK_DEPTH - 2}`), a.binding.isShown(`q${MAX_BLOCK_DEPTH - 1}`)]).toEqual([true, true, false]);
    expect(storedDoc(a)).toEqual(storedDoc(b));
  });

  it("the engine refuses a local removal that would empty a shown container, and nothing is written", () => {
    const { a, b, editor, binding } = boundChain();
    expect(editor.apply({ ops: [{ type: "remove_block", blockId: "extra" }], actor: editor.actor }).ok).toBe(true);
    const before = editor.doc;
    const removal = editor.apply({ ops: [{ type: "remove_block", blockId: "leaf" }], actor: editor.actor });
    expect(removal.ok).toBe(false);
    expect(editor.doc).toEqual(before);
    expect(editor.doc).toEqual(readDoc(a));
    expect(editor.doc).toEqual(readDoc(b));
    binding.destroy();
  });

  it("local changes the engine accepts next to hidden content, and their undo, keep the editor and both replicas equal", () => {
    const { a, b, editor, binding } = boundChain();
    const same = (): void => {
      expect(editor.doc).toEqual(readDoc(a));
      expect(editor.doc).toEqual(readDoc(b));
    };
    const start = editor.doc;
    const parentOfLeaf = `q${MAX_BLOCK_DEPTH - 2}`;
    // Removing a sibling: q98 keeps `leaf`, so it stays shown.
    expect(editor.apply({ ops: [{ type: "remove_block", blockId: "extra" }], actor: editor.actor }).ok).toBe(true);
    expect(idsOf(editor.doc).has(parentOfLeaf)).toBe(true);
    same();
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc).toEqual(start);
    same();
    // Moving a sibling out to the top level.
    expect(editor.apply({ ops: [{ type: "move_block", blockId: "extra", parentId: null, index: 0, from: { parentId: parentOfLeaf, index: 1 } }], actor: editor.actor }).ok).toBe(true);
    same();
    expect(editor.run("undo").ok).toBe(true);
    expect(editor.doc).toEqual(start);
    same();
    binding.destroy();
  });

  it("a peer's removal of the last shown child does the same on the other replica", () => {
    const [a, b, net] = sharedChain(true);
    // Written to the Y.Doc directly: a real editor would not make the removal, a peer that is not one can.
    b.ydoc.transact(() => blocksOf(b.ydoc).delete("leaf"));
    net.settle();
    expectInStep(a, b);
    expect([...idsOf(a.doc)]).toEqual(["k"]);
  });

  it("a peer's move that brings the children within the limit shows the chain again", () => {
    const [a, b, net] = sharedChain(false);
    expect([...idsOf(a.doc)]).toEqual(["k"]);
    // q50 and what is below it go to the top level: q99 is now at level 50.
    b.ydoc.transact(() => writePosition(blocksOf(b.ydoc).get("q50")!, null, "c"));
    net.settle();
    expectInStep(a, b);
    // q49 is left with no child, so neither it nor q0…q48 above it is shown (#618).
    expect([a.binding.isShown("q101"), b.binding.isShown("q101"), a.binding.isShown("q49")]).toEqual([true, true, false]);
    expect(idsOf(a.doc).size).toBe(MAX_BLOCK_DEPTH + 3 - 50);
  });

  it("a local move that brings the children within the limit shows them on the moving replica", () => {
    const [a, b, net] = sharedChain(true);
    // q98 (level 99) goes to the top: q99 and below show under it, and q97 keeps the image s.
    a.edit([{ type: "insert_block", parentId: `q${MAX_BLOCK_DEPTH - 3}`, index: 1, block: leaf("s") }]);
    a.edit([{ type: "move_block", blockId: `q${MAX_BLOCK_DEPTH - 2}`, parentId: null, index: 1, from: { parentId: `q${MAX_BLOCK_DEPTH - 3}`, index: 0 } }]);
    net.settle();
    expectInStep(a, b);
    expect([a.binding.isShown("q101"), b.binding.isShown("q101")]).toEqual([true, true]);
  });
});

describe("many containers left without shown children", () => {
  it("readDoc and the binding stay within the time budget", () => {
    // q0…q98 nest 99 deep; q98 holds the image `keep` and `pairs` containers, each with one child past the limit.
    const pairs = 10_000;
    const ydoc = new Y.Doc();
    ydoc.transact(() => {
      const blocks = blocksOf(ydoc);
      for (let i = 0; i < MAX_BLOCK_DEPTH - 1; i++) blocks.set(`q${i}`, createEntry(quote(`q${i}`), i === 0 ? null : `q${i - 1}`, "a", undefined));
      const parent = `q${MAX_BLOCK_DEPTH - 2}`;
      blocks.set("keep", createEntry(leaf("keep"), parent, "a", undefined));
      for (let i = 0; i < pairs; i++) {
        blocks.set(`e${i}`, createEntry(quote(`e${i}`), parent, "b", undefined));
        blocks.set(`f${i}`, createEntry(quote(`f${i}`), `e${i}`, "a", undefined));
      }
    });
    const timed = <T>(run: () => T): { result: T; ms: number } => {
      run(); // warm-up
      const { ms, value: result } = timeFastest(run);
      return { result, ms };
    };
    const read = timed(() => readDoc(ydoc, testSchema));
    expect(idsOf(read.result).size).toBe(MAX_BLOCK_DEPTH);
    expect(read.ms).toBeLessThan(timeBudgetMs());
    const bound = timed(() => {
      const binding = bindYDoc(ydoc, { schema: testSchema, onRemoteTransaction: () => {} });
      const shown = [binding.isShown("keep"), binding.isShown("e0"), binding.isShown("f0")];
      binding.destroy();
      return shown;
    });
    expect(bound.result).toEqual([true, false, false]);
    expect(bound.ms).toBeLessThan(timeBudgetMs());
  });
});
