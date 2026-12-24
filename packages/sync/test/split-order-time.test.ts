// Worst case for split-off blocks: many of them in one shared text. Typing there, locally or from
// a peer, must not re-sort the whole text each time; splitting or removing them must not either.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Operation } from "@molat/engine";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { bindYDoc, readDoc, type YDocBinding } from "../src/index.ts";
import { textsOf } from "../src/layout.ts";
import { testSchema } from "./support/schema.ts";

const blocks = 2000;
const keystrokes = 300;

function splitText(): Y.Doc {
  const ydoc = new Y.Doc();
  ydoc.clientID = 1;
  const binding = bindYDoc(ydoc, { schema: testSchema, onRemoteTransaction: () => {} });
  binding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "b0", type: "paragraph", content: [{ text: "x".repeat(blocks + 2) }] } }]);
  for (let i = 0; i < blocks; i++) binding.applyOperations([{ type: "split_block", blockId: `b${i}`, offset: 1, newBlockId: `b${i + 1}` }]);
  binding.destroy();
  return ydoc;
}

describe("many split-off blocks in one shared text", () => {
  it("remote keystrokes into that text stay within the time budget", () => {
    const source = splitText();
    const run = (): number => {
      const peer = new Y.Doc();
      peer.clientID = 2;
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(source));
      const receiver = new Y.Doc();
      receiver.clientID = 3;
      Y.applyUpdate(receiver, Y.encodeStateAsUpdate(source));
      let ops = 0;
      const binding = bindYDoc(receiver, { schema: testSchema, onRemoteTransaction: (transaction) => (ops += transaction.ops.length) });
      const updates: Uint8Array[] = [];
      peer.on("update", (update: Uint8Array) => updates.push(update));
      const text = [...textsOf(peer).values()][0] as Y.Text;
      for (let i = 0; i < keystrokes; i++) text.insert(Math.floor(text.length / 2), "q");
      const start = performance.now();
      for (const update of updates) Y.applyUpdate(receiver, update);
      const elapsed = performance.now() - start;
      expect(ops).toBe(keystrokes);
      expect(readDoc(receiver, testSchema).blocks).toHaveLength(blocks + 1);
      binding.destroy();
      return elapsed;
    };
    run(); // warm-up
    expect(Math.min(run(), run(), run())).toBeLessThan(timeBudgetMs()); // the fastest of three runs
  });

  it("local keystrokes into that text stay within the time budget", () => {
    const source = splitText();
    const run = (): number => {
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(source));
      const binding = bindYDoc(ydoc, { schema: testSchema, onRemoteTransaction: () => {} });
      const start = performance.now();
      for (let i = 0; i < keystrokes; i++) binding.applyOperations([{ type: "insert_inline", blockId: `b${blocks >> 1}`, offset: 0, inlines: [{ text: "q" }] }]);
      const elapsed = performance.now() - start;
      binding.destroy();
      return elapsed;
    };
    run(); // warm-up
    expect(Math.min(run(), run(), run())).toBeLessThan(timeBudgetMs()); // the fastest of three runs
  });
});

// #195: each split or remove re-sorted and re-read the whole shared text, so these took quadratic
// time (8,000 splits about 10 s, a batch of 8,000 removes about 6.6 s). split-order-growth.test.ts counts
// that work; the times here cover what it can't count, such as the arrays Yjs moves.
describe("splitting and removing many blocks of one shared text", () => {
  const count = 1500;

  /** A binding whose one block `b0` has `count + 2` characters. */
  function longBlock(): { ydoc: Y.Doc; binding: YDocBinding } {
    const ydoc = new Y.Doc();
    ydoc.clientID = 1;
    const binding = bindYDoc(ydoc, { schema: testSchema, onRemoteTransaction: () => {} });
    binding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "b0", type: "paragraph", content: [{ text: "x".repeat(count + 2) }] } }]);
    return { ydoc, binding };
  }

  /** Splits one character off the end of the text `count` times, one transaction each: `b0` … `b{count}`, in order. */
  function splitAll(binding: YDocBinding): void {
    for (let i = 0; i < count; i++) binding.applyOperations([{ type: "split_block", blockId: `b${i}`, offset: 1, newBlockId: `b${i + 1}` }]);
  }

  const ids = Array.from({ length: count + 1 }, (_, i) => `b${i}`);

  it("splits, one transaction each, stay within the time budget", () => {
    const run = (): Y.Doc => {
      const { ydoc, binding } = longBlock();
      splitAll(binding);
      binding.destroy();
      return ydoc;
    };
    run(); // warm-up
    const { ms, value: ydoc } = timeFastest(run);
    expect(readDoc(ydoc, testSchema).blocks.map((block) => block.id)).toEqual(ids);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("one transaction removing them in document order stays within the time budget", () => {
    const run = (): { ms: number; ydoc: Y.Doc } => {
      const { ydoc, binding } = longBlock();
      splitAll(binding);
      const start = performance.now();
      binding.applyOperations(ids.slice(1).map((blockId): Operation => ({ type: "remove_block", blockId })));
      const ms = performance.now() - start;
      binding.destroy();
      return { ms, ydoc };
    };
    run(); // warm-up
    const runs = [run(), run(), run()];
    expect(readDoc(runs[0]!.ydoc, testSchema).blocks.map((block) => block.id)).toEqual(["b0"]);
    expect(Math.min(...runs.map((each) => each.ms))).toBeLessThan(timeBudgetMs()); // the fastest of three runs
  });
});
