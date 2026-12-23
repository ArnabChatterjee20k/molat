// Every change that arrives is checked for taking an earlier one back. That stays cheap, however many look as if they do.
import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { applyTransaction, createState, invertOperation } from "../src/index.ts";
import type { Actor, Block, EditorState, Operation } from "../src/index.ts";

const elsewhere: Actor = { kind: "system", id: "sync" };
const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });

function arrive(state: EditorState, ...ops: Operation[]): { state: EditorState; ops: readonly Operation[] } {
  const result = applyTransaction(state, { ops, actor: elsewhere, addToHistory: false }, { origin: "remote" });
  if (!result.ok) throw new Error(result.error.message);
  return { state: result.value.state, ops: result.value.transaction.ops };
}

const put = (offset: number, text: string): Operation => ({ type: "insert_inline", blockId: "line0", offset, inlines: [{ text }] });
const take = (offset: number, length: number): Operation => ({ type: "remove_inline", blockId: "line0", offset, length });

const cases: Record<string, () => void> = {
  "the same letter typed and removed in other places": () => {
    let state = createState({ doc: { blocks: [line("line0", "x".repeat(2000))] } });
    for (let i = 0; i < 400; i++) state = arrive(state, i % 2 ? take(1500, 1) : put(i, "x")).state;
  },
  "letters that add up to the same in another order": () => {
    let state = createState({ doc: { blocks: [line("line0", "")] } });
    for (let i = 0; i < 300; i++) state = arrive(state, put(0, i % 2 ? "ab" : "ba")).state;
    for (let i = 0; i < 200; i++) state = arrive(state, take(i, 2)).state;
  },
  "typing in a long document, taken back letter by letter": () => {
    let state = createState({ doc: { blocks: Array.from({ length: 5000 }, (_, i) => line(`line${i}`, `Line ${i}`)) } });
    for (let i = 0; i < 300; i++) state = arrive(state, put(i, "a")).state;
    for (let i = 299; i >= 0; i--) state = arrive(state, take(i, 1)).state;
  },
  "a paste of thousands of lines, taken back at once": () => {
    const start = createState({ doc: { blocks: [line("line0", "start")] } });
    const pasted = arrive(start, { type: "insert_block", parentId: null, index: 1, block: { id: "quote", type: "blockquote", children: Array.from({ length: 5000 }, (_, i) => line(`paste${i}`, `Pasted line ${i}`)) } });
    const back = invertOperation(pasted.ops[0]!);
    if (!back.ok) throw new Error(back.error.message);
    expect(arrive(pasted.state, ...back.value).state.doc.blocks).toEqual(start.doc.blocks);
  },
};

describe("changes that arrive and look like an undo", () => {
  it.each(Object.keys(cases))("%s", { timeout: 60_000 }, (name) => {
    cases[name]!();
    expect(timeFastest(cases[name]!).ms).toBeLessThan(timeBudgetMs());
  });
});
