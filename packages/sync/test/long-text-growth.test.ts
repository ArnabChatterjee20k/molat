// Counts the work of many edits to one long text (test-support/step-count.ts). Each edit went through
// the whole text again, so storing 4,000 of them took 15 s or more, reading 4,000 new marks 10 s (#776),
// and each suggested keystroke took longer than the one before (#797).
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Inline, Operation } from "@molat/engine";
import { countSteps, LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

const { bindYDoc, readDoc } = await loadCounted(() => import("../src/index.ts"));

const word = "wordab";
/** A word and the line break after it. */
const wordLength = word.length + 1;
const each = (count: number, ops: (i: number) => Operation[]): Operation[] => Array.from({ length: count }, (_, i) => ops(i)).flat();
const insertAt = (offset: number): Operation => ({ type: "insert_inline", blockId: "p", offset, inlines: [{ text: "x" }] });

const cases: readonly (readonly [name: string, ops: (words: number) => Operation[]])[] = [
  ["an insert in every word", (words) => each(words, (i) => [insertAt(i * (wordLength + 1))])],
  ["an insert in every word, from the last to the first", (words) => each(words, (i) => [insertAt((words - 1 - i) * wordLength)])],
  ["every word replaced", (words) => each(words, (i) => [{ type: "remove_inline", blockId: "p", offset: i * wordLength, length: word.length }, { type: "insert_inline", blockId: "p", offset: i * wordLength, inlines: [{ text: "newone" }] }])],
  ["every word made bold", (words) => each(words, (i) => [{ type: "add_mark", blockId: "p", from: i * wordLength, to: i * wordLength + word.length, mark: { type: "bold" } }])],
  ["every word commented on and made code", (words) => each(words, (i) => [{ type: "comment", attrs: { thread: "t" } }, { type: "code" }].map((mark) => ({ type: "add_mark", blockId: "p", from: i * wordLength, to: i * wordLength + word.length, mark })))],
];

/** Two documents with one paragraph of `words` words, each on its own line, and what writes and delivers the edits. */
function edited(words: number, opsOf: (words: number) => Operation[]) {
  const writer = new Y.Doc();
  const reader = new Y.Doc();
  const binding = bindYDoc(writer, { onRemoteTransaction: () => {} });
  const content = Array.from({ length: words }, (): Inline[] => [{ text: word }, { type: "hard_break" }]).flat();
  binding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content } }]);
  Y.applyUpdate(reader, Y.encodeStateAsUpdate(writer));
  const received: Operation[] = [];
  bindYDoc(reader, { onRemoteTransaction: ({ ops }) => void received.push(...ops) });
  const before = Y.encodeStateVector(reader);
  const ops = opsOf(words);
  return {
    received,
    store: () => binding.applyOperations(ops),
    read: () => Y.applyUpdate(reader, Y.encodeStateAsUpdate(writer, before)),
    expectSame: () => expect(readDoc(reader)).toEqual(readDoc(writer)),
  };
}

describe("many edits to one long text in one transaction", () => {
  it.each(cases)("8x as many take about 8x the work to store and to read: %s", (_, ops) => {
    const [small, large] = [edited(250, ops), edited(2000, ops)];
    const stored = measureGrowth(small.store, large.store);
    expect(stored.ratio, stored.text).toBeLessThan(LINEAR_LIMIT);
    const read = measureGrowth(small.read, large.read);
    expect(read.ratio, read.text).toBeLessThan(LINEAR_LIMIT);
    expect(large.received.length).toBeGreaterThanOrEqual(2000);
    large.expectSame();
  });

  // Yjs's own walks aren't counted, so 4,000 edits are timed too.
  it.each(cases)("4,000 stay within the time budget: %s", (_, ops) => {
    edited(200, ops).store();
    const [first, second] = [edited(4000, ops), edited(4000, ops)];
    const runs = [first, second];
    expect(timeFastest(() => runs.pop()!.store(), 2).ms).toBeLessThan(timeBudgetMs());
    const reads = [first, second];
    expect(timeFastest(() => reads.pop()!.read(), 2).ms).toBeLessThan(timeBudgetMs());
  });
});

describe("typing suggestions into a long paragraph", () => {
  it("takes no more work for each keystroke as the paragraph gets longer", () => {
    const binding = bindYDoc(new Y.Doc(), { onRemoteTransaction: () => {} });
    binding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "p", type: "paragraph", content: [{ text: "keep" }] } }]);
    const marks = [{ type: "insertion", attrs: { suggestion: "s", author: { kind: "user", id: "u" } } }];
    let typed = 0;
    const type = (count: number): void => {
      for (const end = typed + count; typed < end; typed++) binding.applyOperations([{ type: "insert_inline", blockId: "p", offset: typed, inlines: [{ text: "x", marks }] }]);
    };
    type(500);
    const early = countSteps(() => type(300));
    type(4000);
    const later = countSteps(() => type(300));
    expect(later / early, `${early} steps early, ${later} later`).toBeLessThan(2);
  });
});
