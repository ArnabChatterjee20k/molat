import { describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { applyTransaction, createState, LOG_LIMIT, redo, runCommand, undo } from "../src/index.ts";
import type { Actor, EditorState, Operation, Result } from "../src/index.ts";

const ann: Actor = { kind: "user", id: "ann" };
const agent: Actor = { kind: "agent", id: "writer", model: "m", runId: "r1" };

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function lines(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `line ${i}`);
}

/** "start" in p0 with the caret at its end, a "far" block after it, then a paste of n lines. */
function pasted(n: number): EditorState {
  const state = createState({
    doc: {
      blocks: [
        { id: "p0", type: "paragraph", content: [{ text: "start" }] },
        { id: "far", type: "paragraph", content: [{ text: "far" }] },
      ],
    },
    selection: { kind: "text", anchor: { blockId: "p0", offset: 5 }, head: { blockId: "p0", offset: 5 } },
  });
  return must(runCommand(state, "insertText", { text: lines(n).join("\n") }, ann, { time: 0 })).state;
}

function agentTypes(state: EditorState, blockId: string): EditorState {
  return must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId, offset: 0, inlines: [{ text: "A" }] }], actor: agent })).state;
}

function texts(state: EditorState): string[] {
  return state.doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));
}

/** A paragraph of "ab" n times, a step that removed every "a" with the caret at the end, then an agent's split after the first "b". */
function removalsBeforeCaret(n: number): EditorState {
  const text = "ab".repeat(n);
  const end = { blockId: "p", offset: text.length };
  let state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text }] }] }, selection: { kind: "text", anchor: end, head: end } });
  const removals: Operation[] = [];
  for (let i = n - 1; i >= 0; i--) removals.push({ type: "remove_inline", blockId: "p", offset: 2 * i, length: 1 });
  state = must(applyTransaction(state, { ops: removals, actor: ann }, { time: 0 })).state;
  return must(applyTransaction(state, { ops: [{ type: "split_block", blockId: "p", offset: 1, newBlockId: "q" }], actor: agent }, { time: 100 })).state;
}

/** The text of removalsBeforeCaret(n) is back, with the caret at its end, now in the block split off. */
function expectRestoredWithCaretAtEnd(undone: EditorState, n: number): void {
  expect(texts(undone).join("")).toBe("ab".repeat(n));
  const caret = { blockId: "q", offset: texts(undone)[1]!.length };
  expect(undone.selection).toEqual({ kind: "text", anchor: caret, head: caret });
}

/** Runs `run` once to warm up, then returns its result and how long a second run took. */
function timed<T>(run: () => T): { value: T; ms: number } {
  run();
  const start = performance.now();
  const value = run();
  return { value, ms: performance.now() - start };
}

describe("undo and redo of large steps", () => {
  it("redoes a 500-line paste in time when nothing touched it since", () => {
    let state = pasted(500);
    state = must(undo(state, ann, { time: 10_000 })).state;
    const undone = state;
    const { value, ms } = timed(() => must(redo(undone, ann, { time: 20_000 })).state);
    expect(texts(value)).toEqual([`start${"line 0"}`, ...lines(500).slice(1), "far"]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("undoes and redoes a 1,000-line paste in time while an agent edits another block", () => {
    let state = agentTypes(pasted(1000), "far");
    const { value: undone, ms: undoMs } = timed(() => must(undo(state, ann, { time: 10_000 })).state);
    expect(texts(undone)).toEqual(["start", "Afar"]);
    state = agentTypes(undone, "far");
    const { value: redone, ms: redoMs } = timed(() => must(redo(state, ann, { time: 20_000 })).state);
    expect(texts(redone)).toEqual(["startline 0", ...lines(1000).slice(1), "AAfar"]);
    expect(undoMs + redoMs).toBeLessThan(timeBudgetMs());
  });

  it("redoes a 40-line paste exactly around an agent edit inside it", () => {
    let state = agentTypes(pasted(40), "p0");
    state = must(undo(state, ann, { time: 10_000 })).state;
    expect(texts(state)).toEqual(["Astart", "far"]);
    state = agentTypes(state, "p0");
    state = must(redo(state, ann, { time: 20_000 })).state;
    expect(texts(state)).toEqual(["AAstartline 0", ...lines(40).slice(1), "far"]);
  });

  it("redoes a 1,000-line paste exactly and in time after an agent edit inside it", () => {
    let state = agentTypes(pasted(1000), "p0");
    state = must(undo(state, ann, { time: 10_000 })).state;
    expect(texts(state)).toEqual(["Astart", "far"]);
    // The agent types where the pasted text went: the paste comes back before its letter.
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "p0", offset: 6, inlines: [{ text: "B" }] }], actor: agent })).state;
    const before = state;
    const { value, ms } = timed(() => must(redo(before, ann, { time: 20_000 })).state);
    expect(texts(value)).toEqual(["Astartline 0", ...lines(1000).slice(1, -1), "line 999B", "far"]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("undoes a 1,000-line paste exactly and in time after an agent edited lines inside it", () => {
    let state = pasted(1000);
    const blockIds = state.doc.blocks.map((block) => block.id);
    state = agentTypes(state, blockIds[500]!);
    state = must(applyTransaction(state, { ops: [{ type: "remove_inline", blockId: blockIds[700]!, offset: 0, length: 4 }], actor: agent })).state;
    const before = state;
    const { value, ms } = timed(() => must(undo(before, ann, { time: 10_000 })).state);
    // The agent's letter stays; its removal was of pasted text, which goes either way.
    expect(texts(value)).toEqual(["startA", "far"]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("reports a conflict in time, rather than freezing, when a huge step was split inside since", () => {
    // A later block split in the step's blocks is left to mapping, which is bounded.
    let state = pasted(300);
    state = must(undo(state, ann, { time: 10_000 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "split_block", blockId: "p0", offset: 2, newBlockId: "cut" }], actor: agent })).state;
    const before = state;
    const { value, ms } = timed(() => redo(before, ann, { time: 20_000 }));
    expect(value.ok).toBe(false);
    if (!value.ok) {
      expect(value.error.code).toBe("redo_conflict");
      expect((value.error.details?.cause as { code: string }).code).toBe("too_complex");
    }
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(texts(before)).toEqual(["st", "art", "far"]);
  });
  it("undoes a step of 500 removals before the caret in time after a split in their block", () => {
    // The caret is past every removal: it must remember them without making the step too complex.
    const before = removalsBeforeCaret(500);
    const { value, ms } = timed(() => undo(before, ann, { time: 1000 }));
    expect(ms).toBeLessThan(timeBudgetMs());
    expectRestoredWithCaretAtEnd(must(value).state, 500);
  });
  it("undoes a step of 1,000 removals before the caret after a split in their block, in under 32 times the CPU time of 250", () => {
    // A split in the step's block sends undo to mapping, where each inverse is mapped through the
    // step's later ops and their inverses: about n squared position updates, so 4 times the step
    // takes about 16 times as long (32 leaves room for noise). Work per update that grows with the
    // step (copying the removals a position is past on every update, say) takes 40 times or more;
    // keeping a recovery for each of them runs out of work (too_complex).
    const small = removalsBeforeCaret(250);
    const large = removalsBeforeCaret(1000);
    expectRestoredWithCaretAtEnd(must(undo(small, ann, { time: 1000 })).state, 250);
    expectRestoredWithCaretAtEnd(must(undo(large, ann, { time: 1000 })).state, 1000);
    // The undos above warmed both up. This process's CPU time, not wall-clock time: on a busy
    // machine a short run often finishes before it is preempted and a long one rarely does, which
    // pushed the wall-clock ratio past 32. The sizes take turns and the fastest of three is compared.
    const ms = (state: EditorState) => {
      const start = process.cpuUsage();
      undo(state, ann, { time: 1000 });
      const spent = process.cpuUsage(start);
      return (spent.user + spent.system) / 1000;
    };
    let smallMs = Infinity;
    let largeMs = Infinity;
    for (let run = 0; run < 3; run++) {
      smallMs = Math.min(smallMs, ms(small));
      largeMs = Math.min(largeMs, ms(large));
    }
    expect(largeMs / Math.max(smallMs, 1)).toBeLessThan(32);
  });
  it.each([200, 1000])("undo of %i removals at the caret, after a later insertion in their block, puts the caret back after the removed text", (k) => {
    // Each removal collapses the caret, so mapping it through the step costs about k squared: the
    // caret must still come back where it was, not at the end of the restored text.
    const text = "x".repeat(k) + "y".repeat(k);
    const at = { blockId: "p", offset: k };
    let state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text }] }] }, selection: { kind: "text", anchor: at, head: at } });
    const removals: Operation[] = Array.from({ length: k }, () => ({ type: "remove_inline", blockId: "p", offset: k, length: 1 }));
    state = must(applyTransaction(state, { ops: removals, actor: ann }, { time: 0 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "Z" }] }], actor: agent }, { time: 100 })).state;
    const before = state;
    const { value, ms } = timed(() => undo(before, ann, { time: 1000 }));
    const undone = must(value).state;
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(texts(undone)).toEqual(["Z" + text]);
    const caret = { blockId: "p", offset: k + 1 };
    expect(undone.selection).toEqual({ kind: "text", anchor: caret, head: caret });
  });
});

describe("steps edited inline since", () => {
  it("undo removes the step's own text when a later undo puts text back where it waits", () => {
    let state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "0123" }] }] } });
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "p", offset: 1, inlines: [{ text: "Q" }] }, { type: "remove_inline", blockId: "p", offset: 3, length: 2 }], actor: ann }, { time: 0 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "remove_inline", blockId: "p", offset: 0, length: 2 }], actor: ann }, { time: 5000 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "remove_inline", blockId: "p", offset: 0, length: 1 }], actor: agent }, { time: 6000 })).state;
    state = must(undo(state, ann, { time: 7000 })).state;
    expect(texts(state)).toEqual(["0Q"]);
    state = must(undo(state, ann, { time: 8000 })).state;
    // Q was the step's own text; the agent's removal of 1 stays.
    expect([...texts(state)[0]!].sort().join("")).toBe("023");
  });

  it("undoes a step over many blocks after many edits in one of them", () => {
    const ids = Array.from({ length: 150 }, (_, i) => `p${i}`);
    let state = createState({ doc: { blocks: ids.map((id) => ({ id, type: "paragraph", content: [{ text: "line" }] })) } });
    state = must(applyTransaction(state, { ops: ids.map((id): Operation => ({ type: "insert_inline", blockId: id, offset: 0, inlines: [{ text: "X" }] })), actor: ann }, { time: 0 })).state;
    const edits = Array.from({ length: 12_000 }, (): Operation => ({ type: "insert_inline", blockId: "p0", offset: 5, inlines: [{ text: "b" }] }));
    state = must(applyTransaction(state, { ops: edits, actor: agent }, { time: 5000 })).state;
    const before = state;
    const { value, ms } = timed(() => must(undo(before, ann, { time: 9000 })).state);
    expect(texts(value)[0]).toBe(`line${"b".repeat(12_000)}`);
    expect(texts(value).slice(1).every((text) => text === "line")).toBe(true);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("undoes a 2,000-block step in time after 20,000 edits in one of its blocks", () => {
    // Each of the step's ops only meets the later edits in its own block, so the 20,000 edits in
    // p0 are visited for the one op there, not for every op of the step.
    const ids = Array.from({ length: 2000 }, (_, i) => `p${i}`);
    let state = createState({ doc: { blocks: ids.map((id) => ({ id, type: "paragraph", content: [{ text: "line" }] })) } });
    state = must(applyTransaction(state, { ops: ids.map((id): Operation => ({ type: "insert_inline", blockId: id, offset: 0, inlines: [{ text: "X" }] })), actor: ann }, { time: 0 })).state;
    const edits = Array.from({ length: 20_000 }, (): Operation => ({ type: "insert_inline", blockId: "p0", offset: 5, inlines: [{ text: "b" }] }));
    state = must(applyTransaction(state, { ops: edits, actor: agent }, { time: 5000 })).state;
    const before = state;
    const { value, ms } = timed(() => must(undo(before, ann, { time: 9000 })).state);
    expect(texts(value)[0]).toBe(`line${"b".repeat(20_000)}`);
    expect(texts(value).slice(1).every((text) => text === "line")).toBe(true);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("the shared log", () => {
  it("stays bounded while an idle actor's old step would pin it", () => {
    // Ann makes one step, then goes idle while an agent logs far more than LOG_LIMIT operations.
    let state = pasted(1);
    const annStepStart = state.history.length - 1;
    const ops: Operation[] = [
      { type: "insert_inline", blockId: "far", offset: 0, inlines: [{ text: "x" }] },
      { type: "remove_inline", blockId: "far", offset: 0, length: 1 },
    ];
    for (let i = 0; i < (LOG_LIMIT + 2048) / 2; i++) state = must(applyTransaction(state, { ops, actor: agent, addToHistory: false })).state;
    expect(state.history.length - state.history.log.base).toBeLessThanOrEqual(LOG_LIMIT + 1024);
    expect(state.history.log.base).toBeGreaterThan(annStepStart);
    const result = undo(state, ann);
    expect(result.ok ? "undone" : result.error.code).toBe("nothing_to_undo");
  });
});

describe("bounded work on the direct path", () => {
  it("undoes in time when others backspaced the caret's block many times since", () => {
    // Ann's step adds a block elsewhere while her caret sits at the end of p0; a collaborator
    // then deletes p0's text one character at a time.
    const text = "x".repeat(2000);
    let state = createState({
      doc: { blocks: [{ id: "p0", type: "paragraph", content: [{ text }] }] },
      selection: { kind: "text", anchor: { blockId: "p0", offset: text.length }, head: { blockId: "p0", offset: text.length } },
    });
    state = must(applyTransaction(state, { ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "new", type: "paragraph", content: [] } }], actor: ann }, { time: 0 })).state;
    for (let i = text.length; i > 0; i--) state = must(applyTransaction(state, { ops: [{ type: "remove_inline", blockId: "p0", offset: i - 1, length: 1 }], actor: agent, addToHistory: false })).state;
    const before = state;
    const { value, ms } = timed(() => must(undo(before, ann, { time: 10_000 })).state);
    expect(texts(value)).toEqual([""]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("a transaction larger than the log limit", () => {
  it("keeps its own undo step", () => {
    let state = pasted(1);
    const ops: Operation[] = [];
    for (let i = 0; i < LOG_LIMIT / 2 + 10; i++) ops.push({ type: "insert_inline", blockId: "far", offset: 0, inlines: [{ text: "x" }] }, { type: "remove_inline", blockId: "far", offset: 0, length: 1 });
    ops.push({ type: "insert_inline", blockId: "far", offset: 0, inlines: [{ text: "Z" }] });
    state = must(applyTransaction(state, { ops, actor: agent }, { time: 100_000 })).state;
    expect(texts(state)).toEqual(["startline 0", "Zfar"]);
    // Ann's paste is more than LOG_LIMIT entries back now and is dropped; she types on.
    expect(undo(state, ann).ok ? "undone" : "dropped").toBe("dropped");
    state = must(runCommand(state, "insertText", { text: "!" }, ann, { time: 150_000 })).state;
    state = must(undo(state, ann, { time: 200_000 })).state;
    state = must(undo(state, agent, { time: 300_000 })).state;
    expect(texts(state)).toEqual(["startline 0", "far"]);
  });
});
