// A small update can change the form of a whole list or a long text (#748, #753). Working it out is
// linear in the blocks and items it touches. The work is counted, not timed
// (test-support/step-count.ts), so the code under test is loaded through loadCounted.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Block, Inline, Operation } from "@molat/engine";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

const { bindYDoc, readDoc, blocksOf } = await loadCounted(async () => ({
  ...(await import("../src/index.ts")),
  ...(await import("../src/layout.ts")),
}));

interface Case {
  readonly ops: Operation[];
  /** The update of a peer that changes one block's stored type, and nothing else. */
  readonly receive: () => void;
  readonly ydoc: Y.Doc;
}

function retypedAlone(block: Block, type: string): Case {
  const ydoc = new Y.Doc();
  const ops: Operation[] = [];
  const binding = bindYDoc(ydoc, { onRemoteTransaction: (transaction) => void ops.push(...transaction.ops) });
  binding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block }]);
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(ydoc));
  const before = Y.encodeStateVector(peer);
  blocksOf(peer).get(block.id)!.set("type", type);
  const update = Y.encodeStateAsUpdate(peer, before);
  expect(update.length).toBeLessThan(100);
  return { ops, ydoc, receive: () => Y.applyUpdate(ydoc, update) };
}

const list = (count: number): Block => ({
  id: "L",
  type: "bullet_list",
  children: Array.from({ length: count }, (_, i) => ({ id: `i${i}`, type: "list_item", children: [{ id: `p${i}`, type: "paragraph", content: [{ text: "item" }] }] })),
});
const formatted = (count: number): Block => ({
  id: "x",
  type: "paragraph",
  content: Array.from({ length: count }, (_, i): Inline[] => [{ text: "word", marks: [{ type: i % 2 === 0 ? "bold" : "italic" }] }, i % 3 === 0 ? { type: "mention", attrs: { id: "u", label: "Ada" } } : { type: "hard_break" }]).flat(),
});

describe.each([
  ["a list that alone becomes a task list", list, "task_list", 250],
  ["a formatted paragraph that becomes code", formatted, "code_block", 500],
] as const)("%s", (_, blockOf, type, count) => {
  it("8x as much takes about 8x the work, in the editor's operations and in readDoc", () => {
    const [small, large] = [retypedAlone(blockOf(count), type), retypedAlone(blockOf(count * 8), type)];
    const received = measureGrowth(small.receive, large.receive);
    expect(received.ratio, received.text).toBeLessThan(LINEAR_LIMIT);
    expect(large.ops.length).toBeGreaterThan(0);
    const read = measureGrowth(() => readDoc(small.ydoc), () => readDoc(large.ydoc));
    expect(read.ratio, read.text).toBeLessThan(LINEAR_LIMIT);
  });

  it("stays within the time budget for a large one", () => {
    retypedAlone(blockOf(500), type).receive();
    const cases = Array.from({ length: 3 }, () => retypedAlone(blockOf(5000), type));
    // Each can be received once, so the fastest of three.
    const { ms } = timeFastest(() => {
      const next = cases.pop()!;
      next.receive();
      readDoc(next.ydoc);
    }, 3);
    expect(ms).toBeLessThan(timeBudgetMs());
  }, 60_000);
});
