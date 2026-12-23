import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { applyTransaction, createState, runCommand, undo } from "../src/index.ts";
import type { Actor, EditorState, Operation, Result } from "../src/index.ts";

// Undo keeps track of the merges a position came through, to put restored text on the right side
// of a join point (#594). That bookkeeping must stay within the replay's bounds (#635).

const ann: Actor = { kind: "user", id: "ann" };
const agent: Actor = { kind: "agent", id: "writer", model: "m", runId: "r1" };
const bob: Actor = { kind: "user", id: "bob" };

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

const texts = (state: EditorState) => state.doc.blocks.map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""));

function apply(state: EditorState, actor: Actor, ops: Operation[], time: number): EditorState {
  return must(applyTransaction(state, { ops, actor }, { time })).state;
}

/** Runs `run` once to warm up, then returns its result and the fastest of three more runs. */
function timed<T>(run: () => T): { value: T; ms: number } {
  run();
  return timeFastest(run);
}

describe("join-point bookkeeping stays bounded (#635)", () => {
  it("undoes text after a point where someone pressed Enter and Backspace 20,000 times, in time", () => {
    let state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "0123" }] }] }, selection: { kind: "text", anchor: { blockId: "p", offset: 4 }, head: { blockId: "p", offset: 4 } } });
    state = must(runCommand(state, "insertText", { text: "Q" }, ann, { time: 0 })).state;
    // The agent splits the paragraph before the user's text and joins it back, again and again:
    // the user's text goes through every one of those merges.
    for (let batch = 0; batch < 20; batch++) {
      const ops: Operation[] = [];
      for (let i = 0; i < 1000; i++) {
        const id = `n${batch * 1000 + i}`;
        ops.push({ type: "split_block", blockId: "p", offset: 2, newBlockId: id }, { type: "merge_block", blockId: id, intoBlockId: "p" });
      }
      state = apply(state, agent, ops, 1000 + batch);
    }
    const before = state;
    const { value, ms } = timed(() => must(undo(before, ann, { time: 100_000 })).state);
    expect(texts(value)).toEqual(["0123"]);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("undoes in a long collaborative session where many removals are undone away from the join point", () => {
    // The agent removes every other letter of the first 400.
    const state = longSession((i) => i);
    const undone = undo(state, ann, { time: 600_000 });
    expect(undone.ok ? "ok" : undone.error.code).toBe("ok");
    expect(texts(must(undone).state)[0]).toBe(letters);
  });

  it("undoes in a long collaborative session where many removals are undone at the join point, in time", () => {
    // The agent removes the paragraph's last letter each time: every letter comes back at the join point (#666).
    const state = longSession((i) => letters.length - 1 - i);
    const { value, ms } = timed(() => {
      const undone = undo(state, ann, { time: 600_000 });
      expect(undone.ok ? "ok" : undone.error.code).toBe("ok");
      return must(undone).state;
    });
    expect(texts(value)[0]).toBe(letters);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("undoes removals restored at the join point in time when another block has a long history between them", () => {
    // Someone types in another block after each removal, then edits it 30,000 times: the links
    // the undo reads for each removal include that block's, which it never follows (#690).
    const undoTime = (letterAfterEach: boolean) => {
      const state = longSession((i) => letters.length - 1 - i, { letterAfterEach, removals: 100 });
      const { value, ms } = timed(() => must(undo(state, ann, { time: 600_000 })).state);
      expect(texts(value)[0]).toBe(letters);
      expect(ms).toBeLessThan(timeBudgetMs() / 2);
      return ms;
    };
    // Reading those links once costs about as much as when they aren't there. Copying them for each
    // removal took seven times as long. The comparison holds on a slow machine too, so the session can be short (#1102).
    expect(undoTime(true) / undoTime(false)).toBeLessThan(4);
  });
});

const letters = "abcdefghijklmnopqrstuvwxyz".repeat(16);

/**
 * The agent removes `removals` letters of a paragraph one step at a time, at `removeAt(i)`. Someone
 * types a lot elsewhere. Then the user types in an empty paragraph, a third person joins it to
 * the first one, and the agent undoes its removals. Returns the state before the user's undo.
 */
function longSession(removeAt: (i: number) => number, { letterAfterEach = false, removals = 200 } = {}): EditorState {
  const carol: Actor = { kind: "user", id: "carol" };
  let state = createState({
    doc: {
      blocks: [
        { id: "p", type: "paragraph", content: [{ text: letters }] },
        { id: "q", type: "paragraph", content: [{ text: "" }] },
        { id: "far", type: "paragraph", content: [{ text: "far" }] },
      ],
    },
  });
  for (let i = 0; i < removals; i++) {
    state = apply(state, agent, [{ type: "remove_inline", blockId: "p", offset: removeAt(i), length: 1 }], 1000 * i);
    if (letterAfterEach) state = apply(state, bob, [{ type: "insert_inline", blockId: "far", offset: 0, inlines: [{ text: "y" }] }], 1000 * i + 500);
  }
  // Typed and deleted again: a long history in a short paragraph.
  for (let batch = 0; batch < 30; batch++) {
    state = apply(state, bob, Array.from({ length: 1000 }, (_, i) => (i % 2 === 0 ? { type: "insert_inline" as const, blockId: "far", offset: 0, inlines: [{ text: "x" }] } : { type: "remove_inline" as const, blockId: "far", offset: 0, length: 1 })), 300_000 + batch);
  }
  state = apply(state, ann, [{ type: "insert_inline", blockId: "q", offset: 0, inlines: [{ text: "Q" }] }], 400_000);
  state = apply(state, carol, [{ type: "merge_block", blockId: "q", intoBlockId: "p" }], 401_000);
  // The letters come back before the join point, before the user's text.
  for (let i = 0; i < removals; i++) state = must(undo(state, agent, { time: 500_000 + i })).state;
  expect(texts(state)[0]).toBe(`${letters}Q`);
  return state;
}
