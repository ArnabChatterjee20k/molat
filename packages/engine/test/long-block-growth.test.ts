// Counts the work of many edits to one long block in one transaction, in its own file because the
// counter has to load the engine itself (test-support/step-count.ts). Every edit went through the
// block's whole content again, so 4,000 edits took seconds (#776).
import { describe, expect, it, vi } from "vitest";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";
import type { Actor, EditorState, Inline, Operation, Result } from "../src/index.ts";

const { applyTransaction, blockHash, createState, redo, runAgentEdit, undo } = await loadCounted(() => import("../src/index.ts"));

const user: Actor = { kind: "user", id: "u1" };
const word = "wordab";
/** A word and the line break after it. */
const wordLength = word.length + 1;

function must(result: Result<{ readonly state: EditorState }>): EditorState {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value.state;
}

/** One paragraph of `count` words, each on its own line. */
function wordsState(count: number): EditorState {
  const content = Array.from({ length: count }, (): Inline[] => [{ text: word }, { type: "hard_break" }]).flat();
  return createState({ doc: { blocks: [{ id: "p", type: "paragraph", content }] } });
}

/** How many inlines the content lists copied by `slice` during `run` hold in all: V8's coverage doesn't see those. */
function countCopied(run: () => unknown): number {
  const { slice } = Array.prototype;
  let copied = 0;
  const spy = vi.spyOn(Array.prototype, "slice").mockImplementation(function (this: unknown[], ...range: [number?, number?]) {
    const copy = Reflect.apply(slice, this, range) as unknown[];
    const [first] = copy;
    if (typeof first === "object" && first !== null && !("id" in first) && ("text" in first || "type" in first)) copied += copy.length;
    return copy;
  });
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return copied;
}

const edits: readonly [name: string, ops: (i: number, count: number) => Operation[]][] = [
  ["an insert in every word", (i) => [{ type: "insert_inline", blockId: "p", offset: i * (wordLength + 1), inlines: [{ text: "x" }] }]],
  ["an insert in every word, from the last to the first", (i, count) => [{ type: "insert_inline", blockId: "p", offset: (count - 1 - i) * wordLength, inlines: [{ text: "x" }] }]],
  [
    "every word replaced",
    (i) => [
      { type: "remove_inline", blockId: "p", offset: i * wordLength, length: word.length },
      { type: "insert_inline", blockId: "p", offset: i * wordLength, inlines: [{ text: "newone" }] },
    ],
  ],
  ["every word made bold", (i) => [{ type: "add_mark", blockId: "p", from: i * wordLength, to: i * wordLength + word.length, mark: { type: "bold" } }]],
  ["every other insert at the end", (i, count) => [{ type: "insert_inline", blockId: "p", offset: i % 2 ? count * wordLength + i : 0, inlines: [{ text: "x" }] }]],
  ["a split after every line", (i, count) => (i === count - 1 ? [] : [{ type: "split_block", blockId: i === 0 ? "p" : `s${i - 1}`, offset: wordLength, newBlockId: `s${i}` }])],
];

describe("many edits to one long block in one transaction", () => {
  for (const [name, opsAt] of edits) {
    it(`take work that grows linearly, and so do undo and redo: ${name}`, () => {
      const [smallCount, largeCount] = [200, 1_600];
      const opsFor = (count: number) => Array.from({ length: count }, (_, i) => opsAt(i, count)).flat();
      const [smallOps, largeOps] = [opsFor(smallCount), opsFor(largeCount)];
      let small = wordsState(smallCount);
      let large = wordsState(largeCount);
      const steps: [string, (state: EditorState) => EditorState][] = [
        ["apply", (state) => must(applyTransaction(state, { ops: state.doc.blocks[0]!.content!.length === 2 * smallCount ? smallOps : largeOps, actor: user }))],
        ["undo", (state) => must(undo(state, user))],
        ["redo", (state) => must(redo(state, user))],
      ];
      const original = large.doc;
      for (const [step, apply] of steps) {
        const growth = measureGrowth(() => apply(small), () => apply(large));
        expect(growth.ratio, `${step}: ${growth.text}`).toBeLessThan(LINEAR_LIMIT);
        // A split gives its new block a list of its own, so those copies do grow with what comes after.
        if (!name.includes("split")) {
          const [before, after] = [countCopied(() => apply(small)), countCopied(() => apply(large))];
          expect(after / before, `${step}: ${after} inlines copied for ${largeCount} words, ${before} for ${smallCount}`).toBeLessThan(LINEAR_LIMIT);
        }
        [small, large] = [apply(small), apply(large)];
        if (step === "undo") expect(large.doc).toEqual(original);
      }
    });
  }
});

describe("many suggested removals in one long block in one edit", () => {
  // Every removal strikes a plain stretch and takes out the agent's own insertion beside it.
  const agent = { kind: "agent", id: "writer" } as const;
  const removeAll = (count: number) => {
    const content = Array.from({ length: count }, (_, i): Inline[] => [{ text: "ab" }, { text: "cd", marks: [{ type: "insertion", attrs: { suggestion: `s${i}`, author: agent } }] }]).flat();
    const state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content }] } });
    const expectedBlocks = { p: blockHash(state.doc.blocks[0]!) };
    // The text before each removal has lost the two characters of every insertion taken out so far.
    const ops = Array.from({ length: count }, (_, i): Operation => ({ type: "remove_inline", blockId: "p", offset: 2 * i, length: 4 }));
    return () => {
      const { doc } = must(runAgentEdit(state, { kind: "patch", ops, suggest: true, expectedBlocks }, agent));
      const left = doc.blocks[0]!.content!;
      expect(left).toHaveLength(count);
      expect(left.every((inline) => "text" in inline && inline.text === "ab" && inline.marks?.[0]?.type === "deletion")).toBe(true);
    };
  };

  it("take work that grows linearly", () => {
    const [small, large] = [removeAll(100), removeAll(800)];
    const growth = measureGrowth(small, large);
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
    const [before, after] = [countCopied(small), countCopied(large)];
    expect(after / before, `${after} inlines copied for 800 removals, ${before} for 100`).toBeLessThan(LINEAR_LIMIT);
  });
});
