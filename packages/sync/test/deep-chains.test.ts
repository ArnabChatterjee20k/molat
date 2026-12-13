// A peer can store parent pointers that chain thousands of containers deep. Every reader must
// stay fast and show no more levels than the engine allows (MAX_BLOCK_DEPTH); deeper blocks are
// not shown, the same on every replica.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { MAX_BLOCK_DEPTH, type Block, type Doc } from "@molat/engine";
import { bindYDoc, readDoc } from "../src/index.ts";
import { blocksOf, createEntry, writePosition } from "../src/layout.ts";
import { keyBetween } from "../src/order-key.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { Network, editorDoc, storedDoc, type Replica } from "./support/replicas.ts";
import { testSchema } from "./support/schema.ts";

const quote = (id: string): Block => ({ id, type: "quote", children: [] });

/** Stores `count` quotes, each the parent of the next: q0 at the top, q1 inside it, and so on. */
function storeChain(ydoc: Y.Doc, count: number, first = 0, parentOfFirst: string | null = null): void {
  ydoc.transact(() => {
    const blocks = blocksOf(ydoc);
    for (let i = first; i < first + count; i++) blocks.set(`q${i}`, createEntry(quote(`q${i}`), i === first ? parentOfFirst : `q${i - 1}`, "a", undefined));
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
  const start = performance.now();
  const result = run();
  return { result, ms: performance.now() - start };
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
      const shown = [`q${MAX_BLOCK_DEPTH - 1}`, `q${MAX_BLOCK_DEPTH}`].map((id) => binding.isShown(id));
      binding.destroy();
      return shown;
    });
    expect(result).toEqual([true, false]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("one peer update that builds the chain keeps every replica in step, within the time budget", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    // Warm-up: the same chain of a shallower depth, then removed.
    b.ydoc.transact(() => storeChain(b.ydoc, depth / 4));
    net.settle();
    b.ydoc.transact(() => { for (let i = 0; i < depth / 4; i++) blocksOf(b.ydoc).delete(`q${i}`); });
    net.settle();
    b.ydoc.transact(() => storeChain(b.ydoc, depth));
    // Only what the receiving replica does with the update.
    const start = performance.now();
    net.settle();
    expect(performance.now() - start).toBeLessThan(timeBudgetMs());
    expectInStep(a, b);
    expect(levels(a.doc)).toBe(MAX_BLOCK_DEPTH);
  });

  it("moving a chain deeper hides what passes the limit, and moving it back shows it again", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    // Two chains of 60 at the top level: x0…x59 and q0…q59.
    b.ydoc.transact(() => {
      storeChain(b.ydoc, 60);
      const blocks = blocksOf(b.ydoc);
      for (let i = 0; i < 60; i++) blocks.set(`x${i}`, createEntry(quote(`x${i}`), i === 0 ? null : `x${i - 1}`, "b", undefined));
    });
    net.settle();
    expectInStep(a, b);
    expect(levels(a.doc)).toBe(60);

    // q0 under x59: q-chain levels 61…120, so q40 and below pass the limit.
    b.ydoc.transact(() => writePosition(blocksOf(b.ydoc).get("q0")!, "x59", "a"));
    net.settle();
    expectInStep(a, b);
    expect(levels(a.doc)).toBe(MAX_BLOCK_DEPTH);
    expect([a.binding.isShown("q39"), a.binding.isShown("q40")]).toEqual([true, false]);

    b.ydoc.transact(() => writePosition(blocksOf(b.ydoc).get("q0")!, null, "a"));
    net.settle();
    expectInStep(a, b);
    expect(levels(a.doc)).toBe(60);
    expect(a.binding.isShown("q59")).toBe(true);
  });

  it("a cycle longer than the limit is not shown, and readers stay in step", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    b.ydoc.transact(() => {
      storeChain(b.ydoc, 300);
      writePosition(blocksOf(b.ydoc).get("q0")!, "q299", "a");
    });
    net.settle();
    expectInStep(a, b);
    expect(a.doc.blocks).toEqual([]);
  });
});

describe("local writes around blocks hidden past the limit", () => {
  /** Two replicas sharing a chain of 102 quotes, q0…q101: q100 and q101 are hidden. */
  function sharedChain(): [Replica, Replica, Network] {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    b.ydoc.transact(() => {
      storeChain(b.ydoc, MAX_BLOCK_DEPTH + 2);
      const key = keyBetween(null, null);
      for (let i = 0; i < MAX_BLOCK_DEPTH + 2; i++) writePosition(blocksOf(b.ydoc).get(`q${i}`)!, i === 0 ? null : `q${i - 1}`, key);
    });
    net.settle();
    return [a, b, net];
  }

  it("removing a block and undoing that keeps the hidden blocks below it", () => {
    const [a, b, net] = sharedChain();
    const id = `q${MAX_BLOCK_DEPTH - 1}`;
    a.edit([{ type: "remove_block", blockId: id }]);
    net.settle();
    a.edit([{ type: "insert_block", parentId: `q${MAX_BLOCK_DEPTH - 2}`, index: 0, block: quote(id) }]);
    net.settle();
    for (const replica of [a, b]) {
      expect(blocksOf(replica.ydoc).has(`q${MAX_BLOCK_DEPTH}`)).toBe(true);
      expect(blocksOf(replica.ydoc).has(`q${MAX_BLOCK_DEPTH + 1}`)).toBe(true);
    }
    expectInStep(a, b);
  });

  it("removing a cycle member and undoing that keeps a block hidden by the cycle's span", () => {
    const net = new Network();
    const [a, b] = [net.add("a", 1), net.add("b", 2)];
    // A cycle of MAX_BLOCK_DEPTH quotes (q0's parent is the last), and t under the one before the
    // last: t's walk passes the whole cycle and then itself, so it is hidden.
    const last = MAX_BLOCK_DEPTH - 1;
    b.ydoc.transact(() => {
      const blocks = blocksOf(b.ydoc);
      const key = keyBetween(null, null);
      for (let i = 0; i <= last; i++) blocks.set(`q${i}`, createEntry(quote(`q${i}`), i === 0 ? `q${last}` : `q${i - 1}`, key, undefined));
      blocks.set("t", createEntry(quote("t"), `q${last - 1}`, keyBetween(key, null), undefined));
    });
    net.settle();
    expect(a.binding.isShown("t")).toBe(false);
    a.edit([{ type: "remove_block", blockId: `q${last - 1}` }]);
    net.settle();
    a.edit([{ type: "insert_block", parentId: `q${last - 2}`, index: 0, block: { ...quote(`q${last - 1}`), children: [quote(`q${last}`)] } }]);
    net.settle();
    for (const replica of [a, b]) expect(blocksOf(replica.ydoc).has("t")).toBe(true);
    expectInStep(a, b);
  });

  it("moving a block shallower shows its hidden children on the moving replica too", () => {
    const [a, b, net] = sharedChain();
    a.edit([{ type: "move_block", blockId: `q${MAX_BLOCK_DEPTH - 1}`, parentId: null, index: 1, from: { parentId: `q${MAX_BLOCK_DEPTH - 2}`, index: 0 } }]);
    net.settle();
    expectInStep(a, b);
    expect(a.doc).toEqual(b.doc);
    expect(a.binding.isShown(`q${MAX_BLOCK_DEPTH + 1}`)).toBe(true);
  });
});
