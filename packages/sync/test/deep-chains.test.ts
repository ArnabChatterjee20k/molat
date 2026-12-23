// A peer can store parent pointers that chain thousands of containers deep. Every reader must
// stay fast and show no more levels than the engine allows (MAX_BLOCK_DEPTH); deeper blocks are
// not shown, the same on every replica.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import { createEditor, createSchema, MAX_BLOCK_DEPTH, type Block, type Doc } from "@molat/engine";
import { bindEditor, bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf, createEntry, writePosition } from "../src/layout.ts";
import { keyBetween } from "../src/order-key.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { applyOperations, canonicalDoc } from "./support/reference-applier.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { testSchema } from "./support/schema.ts";

const quote = (id: string): Block => ({ id, type: "quote", children: [] });
/** A block with no children: a quote left with no stored child is not shown (#618), an image is. */
const leaf = (id: string): Block => ({ id, type: "image", attrs: { src: "leaf.png" } });

/**
 * Stores `count` quotes, each the parent of the next: q0 at the top, q1 inside it, and so on.
 * The first MAX_BLOCK_DEPTH of them also hold a leaf image `l<i>` beside the next one. A quote whose
 * children all sit past the limit is not shown (nor are the quotes above it that have no other
 * child), so the leaves are what keep the chain's levels shown.
 */
function storeChain(ydoc: Y.Doc, count: number, first = 0, parentOfFirst: string | null = null): void {
  ydoc.transact(() => {
    const blocks = blocksOf(ydoc);
    for (let i = first; i < first + count; i++) {
      blocks.set(`q${i}`, createEntry(quote(`q${i}`), i === first ? parentOfFirst : `q${i - 1}`, "a", undefined));
      if (i < first + MAX_BLOCK_DEPTH) blocks.set(`l${i}`, createEntry(leaf(`l${i}`), `q${i}`, "b", undefined));
    }
  });
}

/** How many levels of blocks the doc shows. Iterative, so it works on any depth. */
function levels(doc: Doc): number {
  let deepest = 0;
  const stack: [readonly Block[], number][] = [[doc.blocks, 1]];
  while (stack.length > 0) {
    const [blocks, level] = stack.pop()!;
    for (const block of blocks) {
      deepest = Math.max(deepest, level);
      if (block.children !== undefined) stack.push([block.children, level + 1]);
    }
  }
  return deepest;
}

function timed<T>(run: () => T): { result: T; ms: number } {
  run(); // warm-up
  const { ms, value: result } = timeFastest(run);
  return { result, ms };
}

/**
 * How long the binding adds to receiving one peer update: the update applied to a bound Y.Doc
 * that holds `base`, less the same update applied to an unbound one (Yjs alone). Both run once as a warm-up,
 * then three times each, and the fastest run of each counts, so a garbage collection in one run
 * does not decide the result. Also returns the receiving editor's Doc and its Y.Doc.
 */
function bindingTimeOfUpdate(update: Uint8Array, base?: Uint8Array): { ms: number; doc: Doc; ydoc: Y.Doc } {
  const docWith = (): Y.Doc => {
    const ydoc = new Y.Doc();
    if (base !== undefined) Y.applyUpdate(ydoc, base);
    return ydoc;
  };
  const receive = (): { ms: number; doc: Doc; ydoc: Y.Doc } => {
    const ydoc = docWith();
    let doc = readDoc(ydoc, testSchema);
    const binding = bindYDoc(ydoc, { schema: testSchema, onRemoteTransaction: (transaction) => (doc = applyOperations(doc, transaction.ops, testSchema)) });
    const start = performance.now();
    Y.applyUpdate(ydoc, update);
    const ms = performance.now() - start;
    binding.destroy();
    return { ms, doc, ydoc };
  };
  const integrate = (): number => {
    const ydoc = docWith();
    const start = performance.now();
    Y.applyUpdate(ydoc, update);
    return performance.now() - start;
  };
  receive();
  integrate();
  // Interleaved, so both see the same load on the machine.
  const runs = [0, 1, 2].map(() => ({ ...receive(), yjs: integrate() }));
  const fastest = runs.reduce((best, run) => (run.ms < best.ms ? run : best));
  return { ...fastest, ms: fastest.ms - Math.min(...runs.map((run) => run.yjs)) };
}

function expectInStep(...replicas: Replica[]): void {
  for (const replica of replicas) expect(editorDoc(replica)).toEqual(storedDoc(replica));
}

const depth = 20_000;

describe("deep parent chains from a peer", () => {
  it("are a few hundred KB of update", () => {
    const ydoc = new Y.Doc();
    storeChain(ydoc, depth);
    expect(Y.encodeStateAsUpdate(ydoc).length).toBeGreaterThan(200_000);
  });

  it("readDoc shows MAX_BLOCK_DEPTH levels, within the time budget", () => {
    const ydoc = new Y.Doc();
    storeChain(ydoc, depth);
    const { result, ms } = timed(() => readDoc(ydoc, testSchema));
    expect(levels(result)).toBe(MAX_BLOCK_DEPTH);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("binding to such a Y.Doc shows MAX_BLOCK_DEPTH levels, within the time budget", () => {
    const ydoc = new Y.Doc();
    storeChain(ydoc, depth);
    const { result, ms } = timed(() => {
      const binding = bindYDoc(ydoc, { schema: testSchema, onRemoteTransaction: () => {} });
      const shown = [`q${MAX_BLOCK_DEPTH - 2}`, `q${MAX_BLOCK_DEPTH - 1}`].map((id) => binding.isShown(id));
      binding.destroy();
      return shown;
    });
    expect(result).toEqual([true, false]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("one peer update that builds the chain: the binding stays within the time budget and in step", () => {
    const peer = new Y.Doc();
    storeChain(peer, depth);
    const { ms, doc, ydoc } = bindingTimeOfUpdate(Y.encodeStateAsUpdate(peer));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(canonicalDoc(doc)).toEqual(canonicalDoc(readDoc(ydoc, testSchema)));
    expect(levels(doc)).toBe(MAX_BLOCK_DEPTH);
  });

  it("one peer update that builds the chain below a parent cycle: the binding stays within the time budget and in step", () => {
    const peer = new Y.Doc();
    peer.transact(() => {
      blocksOf(peer).set("c0", createEntry(quote("c0"), "c1", "a", undefined));
      blocksOf(peer).set("c1", createEntry(quote("c1"), "c0", "a", undefined));
    });
    storeChain(peer, depth, 0, "c0");
    const { ms, doc, ydoc } = bindingTimeOfUpdate(Y.encodeStateAsUpdate(peer));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(canonicalDoc(doc)).toEqual(canonicalDoc(readDoc(ydoc, testSchema)));
    expect(levels(doc)).toBe(MAX_BLOCK_DEPTH);
  });

  it("one peer update that moves every block of a deep chain at once: the binding stays within the time budget and in step", () => {
    // s0…s98 nest 99 deep, each holding 200 more blocks; t0…t98 nest beside them. Then every s
    // (but s0) moves under a t, so each one moves with the rest of the chain still below it.
    const peer = new Y.Doc();
    peer.transact(() => {
      const blocks = blocksOf(peer);
      for (let i = 0; i < MAX_BLOCK_DEPTH - 1; i++) {
        blocks.set(`s${i}`, createEntry(quote(`s${i}`), i === 0 ? null : `s${i - 1}`, "m", undefined));
        blocks.set(`t${i}`, createEntry(quote(`t${i}`), i === 0 ? null : `t${i - 1}`, "n", undefined));
        for (let j = 0; j < 200; j++) blocks.set(`l${i}.${j}`, createEntry(quote(`l${i}.${j}`), `s${i}`, "a", undefined));
      }
    });
    const base = Y.encodeStateAsUpdate(peer);
    const before = Y.encodeStateVector(peer);
    peer.transact(() => {
      for (let i = 1; i < MAX_BLOCK_DEPTH - 1; i++) writePosition(blocksOf(peer).get(`s${i}`)!, `t${i - 1}`, "z");
    });
    const { ms, doc, ydoc } = bindingTimeOfUpdate(Y.encodeStateAsUpdate(peer, before), base);
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(canonicalDoc(doc)).toEqual(canonicalDoc(readDoc(ydoc, testSchema)));
  });

  it("moving a chain deeper hides what passes the limit, and moving it back shows it again", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    // Two chains of 60 at the top level: x0…x59 and q0…q59.
    b.ydoc.transact(() => {
      storeChain(b.ydoc, 60);
      const blocks = blocksOf(b.ydoc);
      for (let i = 0; i < 60; i++) blocks.set(`x${i}`, createEntry(quote(`x${i}`), i === 0 ? null : `x${i - 1}`, "b", undefined));
      blocks.set("xl", createEntry(leaf("xl"), "x59", "b", undefined));
    });
    net.settle();
    expectInStep(a, b);
    // The deepest level is a leaf: l59 inside q59.
    expect(levels(a.doc)).toBe(61);

    // q0 under x59: q-chain levels 61…120 (a leaf l<i> one level below q<i>), so q39 (level 100,
    // its children past the limit) goes, and the quotes above it that have no leaf shown.
    b.ydoc.transact(() => writePosition(blocksOf(b.ydoc).get("q0")!, "x59", "a"));
    net.settle();
    expectInStep(a, b);
    expect(levels(a.doc)).toBe(MAX_BLOCK_DEPTH);
    expect([a.binding.isShown("l38"), a.binding.isShown("q38"), a.binding.isShown("q39"), a.binding.isShown("l39")]).toEqual([true, true, false, false]);

    b.ydoc.transact(() => writePosition(blocksOf(b.ydoc).get("q0")!, null, "a"));
    net.settle();
    expectInStep(a, b);
    expect(levels(a.doc)).toBe(61);
    expect([a.binding.isShown("q59"), a.binding.isShown("q39"), a.binding.isShown("l39")]).toEqual([true, true, true]);
  });

  it("a cycle longer than the limit shows its first MAX_BLOCK_DEPTH levels, and readers stay in step", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    b.ydoc.transact(() => {
      storeChain(b.ydoc, 300);
      writePosition(blocksOf(b.ydoc).get("q0")!, "q299", "a");
    });
    net.settle();
    expectInStep(a, b);
    // q0 (the smallest id) at the top, q1 inside it, and so on.
    expect(levels(a.doc)).toBe(MAX_BLOCK_DEPTH);
    expect([a.binding.isShown(`q${MAX_BLOCK_DEPTH - 2}`), a.binding.isShown(`q${MAX_BLOCK_DEPTH - 1}`)]).toEqual([true, false]);
  });
});

describe("ops the binding sends stay within the limit one at a time", () => {
  const paragraph = (id: string): Block => ({ id, type: "paragraph", content: [{ text: id }] });
  /** `count` quotes `prefix`0…, each inside the one before; the innermost holds `inner`. */
  const nested = (prefix: string, count: number, inner: Block[]): Block => {
    let block: Block = { id: `${prefix}${count - 1}`, type: "quote", children: inner };
    for (let i = count - 2; i >= 0; i--) block = { id: `${prefix}${i}`, type: "quote", children: [block] };
    return block;
  };

  it("a peer moving a block to the top and nesting new blocks deep inside it: the editor takes the change", () => {
    // c0…c88 nest 89 deep; c88 holds a paragraph and x, at level 90.
    const start: Doc = { blocks: [nested("c", 89, [paragraph("pc"), { id: "x", type: "quote", children: [paragraph("px")] }])] };
    const peer = new Y.Doc();
    const peerBinding = bindYDoc(peer, { schema: testSchema, onRemoteTransaction: () => {} });
    peerBinding.applyOperations(start.blocks.map((block, index) => ({ type: "insert_block", parentId: null, index, block })));
    const local = new Y.Doc();
    Y.applyUpdate(local, Y.encodeStateAsUpdate(peer));
    const editor = createEditor({ doc: readDoc(local, testSchema), schema: createSchema(testSchema) });
    const refused: string[] = [];
    bindEditor(local, editor, { schema: testSchema, onRemoteRefused: (error) => refused.push(error.code) });

    // x goes to the top, then 30 levels go inside it: fine there, too deep where x was.
    const before = Y.encodeStateVector(peer);
    peerBinding.applyOperations([
      { type: "move_block", blockId: "x", parentId: null, index: 0, from: { parentId: "c88", index: 1 } },
      { type: "insert_block", parentId: "x", index: 1, block: nested("n", 30, [paragraph("pn")]) },
    ]);
    Y.applyUpdate(local, Y.encodeStateAsUpdate(peer, before));
    expect(refused).toEqual([]);
    expect(editor.doc).toEqual(readDoc(local, testSchema));
    expect(findBlock(editor.doc.blocks, "pn")).toBeDefined();
  });

  it("a peer moving a block out of one it then removes: the block stays", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    a.edit([{ type: "insert_block", parentId: null, index: 0, block: { id: "r", type: "quote", children: [paragraph("s"), paragraph("t")] } }]);
    net.settle();
    b.edit([
      { type: "move_block", blockId: "s", parentId: null, index: 1, from: { parentId: "r", index: 0 } },
      { type: "remove_block", blockId: "r" },
    ]);
    net.settle();
    expectInStep(a, b);
    expect(editorDoc(a)).toEqual(editorDoc(b));
    expect(a.doc.blocks.map((block) => block.id)).toEqual(["s"]);
  });

  it("a peer moving a block deeper while a block deep inside it moves out", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    // x holds 20 levels, then d with 15 more: 36 levels in all. y nests 80 deep, z 70.
    const x: Block = { id: "x", type: "quote", children: [nested("i", 19, [{ id: "d", type: "quote", children: [nested("j", 14, [paragraph("pj")])] }])] };
    a.edit([
      { type: "insert_block", parentId: null, index: 0, block: x },
      { type: "insert_block", parentId: null, index: 1, block: nested("y", 80, [paragraph("py")]) },
      { type: "insert_block", parentId: null, index: 2, block: nested("z", 70, [paragraph("pz")]) },
    ]);
    net.settle();
    // d goes under y79 (levels 81…96), then x under z69 (levels 71…90 once d is out).
    b.edit([
      { type: "move_block", blockId: "d", parentId: "y79", index: 1, from: { parentId: "i18", index: 0 } },
      { type: "insert_block", parentId: "i18", index: 0, block: paragraph("pi") },
      { type: "move_block", blockId: "x", parentId: "z69", index: 1, from: { parentId: null, index: 0 } },
    ]);
    net.settle();
    expectInStep(a, b);
    expect(editorDoc(a)).toEqual(editorDoc(b));
    expect(levels(a.doc)).toBe(96);
  });
});

describe("local writes around blocks hidden past the limit", () => {
  /** A quote holding a leaf image, as it sits in the chain (the leaf is `l` plus the quote's number unless named). */
  const withLeaf = (id: string, leafId = `l${id.slice(1)}`): Block => ({ ...quote(id), children: [leaf(leafId)] });

  /**
   * Two replicas sharing a chain of 102 quotes, q0…q101, each of the first 100 with a leaf l<i> and q101 with the leaf `end`:
   * q99 (level 100) has only children past the limit, so q99, q100 and q101 are hidden; q98 and l98 are the deepest shown.
   */
  function sharedChain(): [Replica, Replica, Network] {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    b.ydoc.transact(() => {
      storeChain(b.ydoc, MAX_BLOCK_DEPTH + 2);
      const key = keyBetween(null, null);
      for (let i = 0; i < MAX_BLOCK_DEPTH + 2; i++) writePosition(blocksOf(b.ydoc).get(`q${i}`)!, i === 0 ? null : `q${i - 1}`, key);
      // The last quote holds a leaf too, so it shows once a move brings it within the limit.
      blocksOf(b.ydoc).set("end", createEntry(leaf("end"), `q${MAX_BLOCK_DEPTH + 1}`, key, undefined));
    });
    net.settle();
    return [a, b, net];
  }

  it("removing a block and undoing that keeps the hidden blocks below it", () => {
    const [a, b, net] = sharedChain();
    const id = `q${MAX_BLOCK_DEPTH - 2}`;
    a.edit([{ type: "remove_block", blockId: id }]);
    net.settle();
    a.edit([{ type: "insert_block", parentId: `q${MAX_BLOCK_DEPTH - 3}`, index: 0, block: withLeaf(id) }]);
    net.settle();
    for (const replica of [a, b]) {
      expect(blocksOf(replica.ydoc).has(`q${MAX_BLOCK_DEPTH}`)).toBe(true);
      expect(blocksOf(replica.ydoc).has(`q${MAX_BLOCK_DEPTH + 1}`)).toBe(true);
    }
    expectInStep(a, b);
  });

  it("removing a cycle member and undoing that keeps a hidden block below the cycle", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    // A cycle of MAX_BLOCK_DEPTH quotes (q0's parent is the last; q0 shows at the top, the last at
    // level MAX_BLOCK_DEPTH), and t under the last, so t is hidden. Removing a member settles the cycle.
    const last = MAX_BLOCK_DEPTH - 1;
    b.ydoc.transact(() => {
      const blocks = blocksOf(b.ydoc);
      const key = keyBetween(null, null);
      for (let i = 0; i <= last; i++) blocks.set(`q${i}`, createEntry(quote(`q${i}`), i === 0 ? `q${last}` : `q${i - 1}`, key, undefined));
      // A leaf at level MAX_BLOCK_DEPTH keeps the cycle shown: the last member's only child is t, past the limit.
      blocks.set("leaf", createEntry(leaf("leaf"), `q${last - 1}`, keyBetween(key, null), undefined));
      blocks.set("t", createEntry(leaf("t"), `q${last}`, keyBetween(key, null), undefined));
    });
    net.settle();
    expect(a.binding.isShown("t")).toBe(false);
    a.edit([{ type: "remove_block", blockId: `q${last - 1}` }]);
    net.settle();
    a.edit([{ type: "insert_block", parentId: `q${last - 2}`, index: 0, block: withLeaf(`q${last - 1}`, "leaf") }]);
    net.settle();
    for (const replica of [a, b]) expect(blocksOf(replica.ydoc).has("t")).toBe(true);
    expectInStep(a, b);
  });

  it("undoing a removal after a peer moved the place shallower shows the blocks that were hidden below it", () => {
    const [a, b, net] = sharedChain();
    const id = `q${MAX_BLOCK_DEPTH - 2}`;
    a.edit([{ type: "remove_block", blockId: id }]);
    b.edit([{ type: "move_block", blockId: "q50", parentId: null, index: 1, from: { parentId: "q49", index: 0 } }]);
    net.settle();
    a.edit([{ type: "insert_block", parentId: `q${MAX_BLOCK_DEPTH - 3}`, index: 0, block: withLeaf(id) }]);
    net.settle();
    expect([a.binding.isShown(`q${MAX_BLOCK_DEPTH + 1}`), b.binding.isShown(`q${MAX_BLOCK_DEPTH + 1}`)]).toEqual([true, true]);
    expectInStep(a, b);
    expect(editorDoc(a)).toEqual(editorDoc(b));
  });

  it("moving a block shallower shows its hidden children on the moving replica too", () => {
    const [a, b, net] = sharedChain();
    a.edit([{ type: "move_block", blockId: `q${MAX_BLOCK_DEPTH - 2}`, parentId: null, index: 1, from: { parentId: `q${MAX_BLOCK_DEPTH - 3}`, index: 0 } }]);
    net.settle();
    expectInStep(a, b);
    expect(a.doc).toEqual(b.doc);
    expect(a.binding.isShown(`q${MAX_BLOCK_DEPTH + 1}`)).toBe(true);
  });
});

describe("blocks below a stored parent cycle, near the limit", () => {
  /**
   * Replicas sharing a 2-cycle c0 ↔ c1 (c0 shown at the top, c1 inside it), a chain t1…t(length)
   * below `under` (its last a leaf image), and a top-level image x. With `under` = c0, t(n) sits at level n + 1.
   */
  function cycleWithTail(under: "c0" | "c1", length: number): [Replica, Replica, Network] {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    b.ydoc.transact(() => {
      const blocks = blocksOf(b.ydoc);
      const key = keyBetween(null, null);
      blocks.set("c0", createEntry(quote("c0"), "c1", key, undefined));
      blocks.set("c1", createEntry(quote("c1"), "c0", key, undefined));
      for (let i = 1; i <= length; i++) blocks.set(`t${i}`, createEntry((i === length ? leaf : quote)(`t${i}`), i === 1 ? under : `t${i - 1}`, key, undefined));
      blocks.set("x", createEntry(leaf("x"), null, keyBetween(key, null), undefined));
    });
    net.settle();
    return [a, b, net];
  }

  /** Every replica's editor Doc matches its Y.Doc and every other replica's, and a replica joining now loads the same. */
  function expectConverged(net: Network): void {
    const joined = net.add(`late${net.replicas.length}`, 100 + net.replicas.length);
    expectInStep(...net.replicas);
    for (const replica of net.replicas) expect(editorDoc(replica), replica.name).toEqual(editorDoc(joined));
  }

  it("a local insert at the deepest level the editor allows shows on every replica", () => {
    const [a, b, net] = cycleWithTail("c0", MAX_BLOCK_DEPTH - 1);
    const deepest = `t${MAX_BLOCK_DEPTH - 2}`;
    expect(a.binding.isShown(deepest)).toBe(true);
    a.edit([{ type: "insert_block", parentId: deepest, index: 0, block: leaf("new") }]);
    net.settle();
    expect([a.binding.isShown("new"), b.binding.isShown("new")]).toEqual([true, true]);
    expectConverged(net);
  });

  it("a local move to the deepest level the editor allows shows on every replica", () => {
    const [a, b, net] = cycleWithTail("c0", MAX_BLOCK_DEPTH - 1);
    a.edit([{ type: "move_block", blockId: "x", parentId: `t${MAX_BLOCK_DEPTH - 2}`, index: 0, from: { parentId: null, index: 1 } }]);
    net.settle();
    expect([a.binding.isShown("x"), b.binding.isShown("x")]).toEqual([true, true]);
    expectConverged(net);
  });

  it("a peer making the cycle longer leaves live replicas showing what a fresh load shows", () => {
    // n goes between c0 and c1 at the top of the cycle: the levels below c0 stay the same.
    const [a, b, net] = cycleWithTail("c0", MAX_BLOCK_DEPTH - 2);
    expect(a.binding.isShown(`t${MAX_BLOCK_DEPTH - 2}`)).toBe(true);
    b.ydoc.transact(() => {
      const blocks = blocksOf(b.ydoc);
      blocks.set("n", createEntry(quote("n"), "c1", keyBetween(null, null), undefined));
      writePosition(blocks.get("c0")!, "n", keyBetween(null, null));
    });
    net.settle();
    expectConverged(net);
  });

  it("a peer putting a block above the tail's cycle member hides what then passes the limit", () => {
    // n goes between c0 and c1, above c1: everything below c1 moves one level deeper.
    const [a, b, net] = cycleWithTail("c1", MAX_BLOCK_DEPTH - 2);
    expect(a.binding.isShown(`t${MAX_BLOCK_DEPTH - 2}`)).toBe(true);
    b.ydoc.transact(() => {
      const blocks = blocksOf(b.ydoc);
      blocks.set("n", createEntry(quote("n"), "c0", keyBetween(null, null), undefined));
      writePosition(blocks.get("c1")!, "n", keyBetween(null, null));
    });
    net.settle();
    expect(a.binding.isShown(`t${MAX_BLOCK_DEPTH - 2}`)).toBe(false);
    expectConverged(net);
  });
});

describe("live replicas and a fresh load agree, around cycles and the limit", () => {
  /** A stored state of quotes b0…b(n-1) as parent indexes (-1: the top): mostly one long chain, with some pointers elsewhere (cycles, the top). */
  const chainState = fc.integer({ min: 1, max: MAX_BLOCK_DEPTH + 30 }).chain((n) =>
    fc.array(fc.oneof({ weight: 12, arbitrary: fc.constant(-2) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: n - 1 }) }, { weight: 1, arbitrary: fc.constant(-1) }), {
      minLength: n,
      maxLength: n,
    }).map((parents) => parents.map((parent, i) => (parent === -2 ? i - 1 : parent))),
  );
  /** A parent cycle of b0…b(length-1) with a chain below one of its members that ends near the limit. */
  const cycleTailState = fc
    .record({ length: fc.integer({ min: 1, max: 40 }), tail: fc.integer({ min: MAX_BLOCK_DEPTH - 45, max: MAX_BLOCK_DEPTH + 3 }), member: fc.nat() })
    .map(({ length, tail, member }) => [
      ...Array.from({ length }, (_, i) => (i === 0 ? length - 1 : i - 1)),
      ...Array.from({ length: tail }, (_, i) => (i === 0 ? member % length : length + i - 1)),
    ]);
  const storedState = fc.oneof(chainState, cycleTailState);
  type Step =
    | { kind: "repoint"; block: number; parent: number }
    | { kind: "add"; parent: number }
    | { kind: "insert"; parent: number }
    | { kind: "move"; block: number; parent: number }
    | { kind: "remove"; block: number };
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("repoint" as const), block: fc.nat(), parent: fc.integer({ min: -1, max: 1000 }) }),
    fc.record({ kind: fc.constant("add" as const), parent: fc.integer({ min: -1, max: 1000 }) }),
    fc.record({ kind: fc.constant("insert" as const), parent: fc.nat() }),
    fc.record({ kind: fc.constant("move" as const), block: fc.nat(), parent: fc.integer({ min: -1, max: 1000 }) }),
    fc.record({ kind: fc.constant("remove" as const), block: fc.nat() }),
  );

  /** Every shown block with its level and the height of its subtree. */
  function shownBlocks(doc: Doc): { id: string; parentId: string | null; index: number; level: number; height: number }[] {
    const all: { id: string; parentId: string | null; index: number; level: number; height: number }[] = [];
    const walk = (blocks: readonly Block[], parentId: string | null, level: number): number => {
      let tallest = 0;
      blocks.forEach((block, index) => {
        const entry = { id: block.id, parentId, index, level, height: 1 };
        all.push(entry);
        entry.height = 1 + walk(block.children ?? [], block.id, level + 1);
        tallest = Math.max(tallest, entry.height);
      });
      return tallest;
    };
    walk(doc.blocks, null, 1);
    return all;
  }

  // The parts share the runs, so each has a time limit of its own.
  it.each([1, 2])("after every peer change and local edit, part %s", () => {
    fc.assert(
      fc.property(storedState, fc.array(step, { maxLength: 12 }), (parents, steps) => {
        const net = new Network();
        const [a, b] = [net.add("a", 1), net.add("b", 2)];
        const ids = parents.map((_, i) => `b${i}`);
        const key = keyBetween(null, null);
        b.ydoc.transact(() => {
          const blocks = blocksOf(b.ydoc);
          parents.forEach((parent, i) => {
            blocks.set(ids[i]!, createEntry(quote(ids[i]!), parent === -1 ? null : ids[parent]!, key, undefined));
          });
        });
        net.settle();
        let added = 0;
        for (const s of steps) {
          const stored = [...blocksOf(b.ydoc).keys()].sort();
          // Not the paragraph shown for an emptied document: it isn't stored, and holds no blocks.
          const shown = shownBlocks(a.doc).filter(({ id }) => stored.includes(id));
          if (s.kind === "repoint" || s.kind === "add") {
            if (stored.length === 0 && s.kind === "repoint") continue;
            const parent = s.parent === -1 || stored.length === 0 ? null : stored[s.parent % stored.length]!;
            b.ydoc.transact(() => {
              const blocks = blocksOf(b.ydoc);
              if (s.kind === "add") blocks.set(`p${added}`, createEntry(quote(`p${added++}`), parent, key, undefined));
              else writePosition(blocks.get(stored[s.block % stored.length]!)!, parent, key);
            });
          } else if (shown.length > 0) {
            if (s.kind === "insert") {
              const target = shown[s.parent % shown.length]!;
              // The engine refuses blocks past MAX_BLOCK_DEPTH; so does this test.
              if (target.level >= MAX_BLOCK_DEPTH) continue;
              a.edit([{ type: "insert_block", parentId: target.id, index: 0, block: quote(`l${added++}`) }]);
            } else if (s.kind === "remove") {
              const target = shown[s.block % shown.length]!;
              // The engine refuses a change that leaves a container with no children; so does this test.
              if (target.parentId !== null && findBlock(a.doc.blocks, target.parentId)!.children!.length === 1) continue;
              a.edit([{ type: "remove_block", blockId: target.id }]);
            } else {
              const block = shown[s.block % shown.length]!;
              const target = s.parent === -1 ? null : shown[s.parent % shown.length]!;
              const isInside = target !== null && shownBlocks({ blocks: [findBlock(a.doc.blocks, block.id)!] }).some((other) => other.id === target.id);
              const leavesEmpty = block.parentId !== null && block.parentId !== target?.id && findBlock(a.doc.blocks, block.parentId)!.children!.length === 1;
              if (isInside || leavesEmpty || (target?.level ?? 0) + block.height > MAX_BLOCK_DEPTH) continue;
              const siblings = target === null ? a.doc.blocks : findBlock(a.doc.blocks, target.id)!.children!;
              const index = siblings.filter((other) => other.id !== block.id).length;
              a.edit([{ type: "move_block", blockId: block.id, parentId: target?.id ?? null, index, from: { parentId: block.parentId, index: block.index } }]);
            }
          }
          net.settle();
          expectInStep(a, b);
          expect(editorDoc(a)).toEqual(editorDoc(b));
        }
        const joined = net.add("late", 3);
        expect(editorDoc(joined)).toEqual(editorDoc(a));
      }),
      { numRuns: Math.ceil(propertyRuns() / 2) },
    );
  });
});

function findBlock(blocks: readonly Block[], id: string): Block | undefined {
  const stack = [...blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.id === id) return block;
    stack.push(...(block.children ?? []));
  }
  return undefined;
}
