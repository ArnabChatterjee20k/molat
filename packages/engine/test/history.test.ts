import { describe, expect, it } from "vitest";
import { applyTransaction, createState, redo, runCommand, undo } from "../src/index.ts";
import type { Actor, EditorState, Operation } from "../src/index.ts";
import { replay } from "../src/commands.ts";
import { parse, render } from "./doc-text.ts";

const ann: Actor = { kind: "user", id: "ann" };
const agent: Actor = { kind: "agent", id: "writer", model: "m", runId: "r1" };

function stateOf(text: string): EditorState {
  const parsed = parse(text);
  return createState({ doc: parsed.doc, ...(parsed.selection ? { selection: parsed.selection } : {}) });
}

function must<T>(result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function type(state: EditorState, text: string, time: number, actor: Actor = ann): EditorState {
  return must(runCommand(state, "insertText", { text }, actor, { time })).state;
}

const show = (state: EditorState) => render(state.doc, state.selection);

describe("undo and redo", () => {
  it("groups fast contiguous typing into one step", () => {
    let state = stateOf("<p>|</p>");
    state = type(state, "a", 0);
    state = type(state, "b", 100);
    state = type(state, "c", 200);
    state = must(undo(state, ann, { time: 300 })).state;
    expect(show(state)).toBe("<p>|</p>");
  });

  it("starts a new step after a pause", () => {
    let state = stateOf("<p>|</p>");
    state = type(state, "a", 0);
    state = type(state, "b", 2000);
    state = must(undo(state, ann, { time: 2100 })).state;
    expect(show(state)).toBe("<p>a|</p>");
  });

  it("starts a new step when typing jumps elsewhere", () => {
    let state = stateOf("<p>|xy</p>");
    state = type(state, "a", 0);
    state = must(applyTransaction(state, { ops: [], actor: ann, selectionAfter: { kind: "text", anchor: { blockId: "b1", offset: 3 }, head: { blockId: "b1", offset: 3 } } })).state;
    state = type(state, "b", 100);
    state = must(undo(state, ann, { time: 200 })).state;
    expect(show(state)).toBe("<p>axy|</p>");
  });

  it("groups backspaces into one step", () => {
    let state = stateOf("<p>abc|</p>");
    for (let i = 0; i < 3; i++) state = must(runCommand(state, "deleteBackward", undefined, ann, { time: i * 100 })).state;
    expect(show(state)).toBe("<p>|</p>");
    state = must(undo(state, ann, { time: 400 })).state;
    expect(show(state)).toBe("<p>abc|</p>");
  });

  it("redoes what was undone, and new edits clear redo", () => {
    let state = stateOf("<p>|</p>");
    state = type(state, "a", 0);
    state = must(undo(state, ann, { time: 1000 })).state;
    state = must(redo(state, ann, { time: 2000 })).state;
    expect(show(state)).toBe("<p>a|</p>");
    state = must(undo(state, ann, { time: 3000 })).state;
    state = type(state, "z", 4000);
    const again = redo(state, ann);
    expect(!again.ok && again.error.code).toBe("nothing_to_redo");
  });

  it("restores marks exactly: **ab**cd, bold 0..4, undo keeps ab bold", () => {
    let state = stateOf("<p>[<b>ab</b>cd]</p>");
    state = must(runCommand(state, "setMark", { type: "bold" }, ann, { time: 0 })).state;
    expect(render(state.doc)).toBe("<p><b>abcd</b></p>");
    state = must(undo(state, ann, { time: 1000 })).state;
    expect(render(state.doc)).toBe("<p><b>ab</b>cd</p>");
  });

  it("restores marks that a conflicting mark removed", () => {
    let state = stateOf("<p>[<b>ab</b><sub>cd</sub>]</p>");
    state = must(runCommand(state, "toggleMark", { type: "code" }, ann, { time: 0 })).state;
    state = must(runCommand(state, "toggleMark", { type: "superscript" }, ann, { time: 1000 })).state;
    state = must(undo(state, ann, { time: 2000 })).state;
    state = must(undo(state, ann, { time: 3000 })).state;
    expect(render(state.doc)).toBe("<p><b>ab</b><sub>cd</sub></p>");
  });

  it("records no step for a change that changed nothing, so undo cannot get stuck", () => {
    let state = stateOf("<p>|ab</p>");
    state = type(state, "x", 0);
    state = must(applyTransaction(state, { ops: [], actor: ann, selectionAfter: { kind: "text", anchor: { blockId: "b1", offset: 0 }, head: { blockId: "b1", offset: 3 } } })).state;
    // Nothing in the range is bold, so this removes nothing and its inverse is empty.
    state = must(runCommand(state, "removeMark", { type: "bold" }, ann, { time: 1000 })).state;
    state = must(undo(state, ann, { time: 2000 })).state;
    expect(render(state.doc)).toBe("<p>ab</p>");
    const next = undo(state, ann, { time: 3000 });
    expect(!next.ok && next.error.code).toBe("nothing_to_undo");
  });

  it("does not record transactions with addToHistory: false", () => {
    let state = stateOf("<p>|</p>");
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: "remote" }] }], actor: ann, addToHistory: false })).state;
    expect(!undo(state, ann).ok).toBe(true);
  });
});

describe("undo per actor", () => {
  it("undoing the user's typing leaves the agent's edit in place", () => {
    let state = stateOf("<p>|</p><p>x</p>");
    state = type(state, "hello", 0);
    const agentOp: Operation = { type: "insert_inline", blockId: "b2", offset: 1, inlines: [{ text: " by agent" }] };
    state = must(applyTransaction(state, { ops: [agentOp], actor: agent }, { time: 100 })).state;
    state = must(undo(state, ann, { time: 200 })).state;
    expect(render(state.doc)).toBe("<p></p><p>x by agent</p>");
    state = must(undo(state, agent, { time: 300 })).state;
    expect(render(state.doc)).toBe("<p></p><p>x</p>");
  });

  it("rebases the user's step past the agent's insert in the same block", () => {
    let state = stateOf("<p>abc|</p>");
    state = type(state, "XY", 0);
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: ">> " }] }], actor: agent }, { time: 100 })).state;
    expect(render(state.doc)).toBe("<p>>> abcXY</p>");
    state = must(undo(state, ann, { time: 200 })).state;
    expect(render(state.doc)).toBe("<p>>> abc</p>");
  });

  it("keeps the agent's text typed inside the user's range when undoing the user", () => {
    let state = stateOf("<p>|</p>");
    state = type(state, "abcd", 0);
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 2, inlines: [{ text: "--" }] }], actor: agent }, { time: 100 })).state;
    state = must(undo(state, ann, { time: 200 })).state;
    expect(render(state.doc)).toBe("<p>--</p>");
  });

  it("follows a block the agent split and merged", () => {
    let state = stateOf("<p>ab|</p><p>cd</p>");
    state = type(state, "Z", 0);
    state = must(applyTransaction(state, { ops: [{ type: "merge_block", blockId: "b2", intoBlockId: "b1" }], actor: agent }, { time: 100 })).state;
    expect(render(state.doc)).toBe("<p>abZcd</p>");
    state = must(undo(state, ann, { time: 200 })).state;
    expect(render(state.doc)).toBe("<p>abcd</p>");
  });

  it("leaves another actor's steps untouched (same objects) when typing elsewhere", () => {
    let state = stateOf("<p>|</p><p>x</p>");
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b2", offset: 1, inlines: [{ text: "y" }] }], actor: agent }, { time: 0 })).state;
    const before = state.history.actors.get("agent:writer");
    state = type(state, "a", 100);
    expect(state.history.actors.get("agent:writer")).toBe(before);
  });

  // Review of PR #8: older steps are in older coordinates, so they must be mapped past everything after them.
  it("a second undo keeps the agent's text (abc: x@0, yy@0, agent Z@1)", () => {
    let state = stateOf("<p>|abc</p>");
    state = type(state, "x", 0);
    state = must(applyTransaction(state, { ops: [], actor: ann, selectionAfter: { kind: "text", anchor: { blockId: "b1", offset: 0 }, head: { blockId: "b1", offset: 0 } } })).state;
    state = type(state, "yy", 2000);
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "Z" }] }], actor: agent }, { time: 2100 })).state;
    expect(render(state.doc)).toBe("<p>yZyxabc</p>");
    state = must(undo(state, ann, { time: 3000 })).state;
    expect(render(state.doc)).toBe("<p>Zxabc</p>");
    state = must(undo(state, ann, { time: 4000 })).state;
    expect(render(state.doc)).toBe("<p>Zabc</p>");
  });

  it("undoing a step of several ops keeps the agent's text (abcdef: X@3 then remove 0..2, agent Z@2)", () => {
    let state = stateOf("<p>abcdef</p>");
    const ops: Operation[] = [
      { type: "insert_inline", blockId: "b1", offset: 3, inlines: [{ text: "X" }] },
      { type: "remove_inline", blockId: "b1", offset: 0, length: 2 },
    ];
    state = must(applyTransaction(state, { ops, actor: ann }, { time: 0 })).state;
    expect(render(state.doc)).toBe("<p>cXdef</p>");
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 2, inlines: [{ text: "Z" }] }], actor: agent }, { time: 100 })).state;
    state = must(undo(state, ann, { time: 200 })).state;
    expect(render(state.doc)).toBe("<p>abcZdef</p>");
  });

  it("undoing typing removes a letter that undoing a later backspace put back next to the agent's text (78acd9: c deleted, agent Y@3)", () => {
    let state = stateOf("<p>78|9</p>");
    state = type(state, "acd", 0);
    state = must(applyTransaction(state, { ops: [], actor: ann, selectionAfter: { kind: "text", anchor: { blockId: "b1", offset: 4 }, head: { blockId: "b1", offset: 4 } } })).state;
    state = must(runCommand(state, "deleteBackward", undefined, ann, { time: 2000 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 3, inlines: [{ text: "Y" }] }], actor: agent }, { time: 2100 })).state;
    expect(render(state.doc)).toBe("<p>78aYd9</p>");
    state = must(undo(state, ann, { time: 3000 })).state;
    expect(render(state.doc)).toBe("<p>78acYd9</p>");
    state = must(undo(state, ann, { time: 4000 })).state;
    expect(render(state.doc)).toBe("<p>78Y9</p>");
  });

  it("undoing typing removes a letter that undoing a later backspace put back after the user typed and deleted there (789cd: c deleted, b typed and deleted, agent Y@3)", () => {
    const caretAt = (state: EditorState, offset: number) =>
      must(applyTransaction(state, { ops: [], actor: ann, selectionAfter: { kind: "text", anchor: { blockId: "b1", offset }, head: { blockId: "b1", offset } } })).state;
    let state = stateOf("<p>789|</p>");
    state = type(state, "cd", 0);
    state = must(runCommand(caretAt(state, 4), "deleteBackward", undefined, ann, { time: 2000 })).state;
    state = type(caretAt(state, 3), "b", 4000);
    state = must(runCommand(caretAt(state, 3), "deleteForward", undefined, ann, { time: 6000 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 3, inlines: [{ text: "Y" }] }], actor: agent }, { time: 7000 })).state;
    expect(render(state.doc)).toBe("<p>789Yd</p>");
    const undone: string[] = [];
    for (let time = 8000; ; time += 1000) {
      const result = undo(state, ann, { time });
      if (!result.ok) break;
      state = result.value.state;
      undone.push(render(state.doc));
    }
    expect(undone).toEqual(["<p>789bYd</p>", "<p>789Yd</p>", "<p>789cYd</p>", "<p>789Y</p>"]);
  });

  it("undoing typing still works after two separate backspaces inside it and an agent insert between them (hijkl: i and j deleted, agent V@2)", () => {
    const caretAt = (state: EditorState, blockId: string, offset: number) =>
      must(applyTransaction(state, { ops: [], actor: ann, selectionAfter: { kind: "text", anchor: { blockId, offset }, head: { blockId, offset } } })).state;
    let state = stateOf("<p>|M</p>");
    state = type(state, "hijkl", 0);
    state = must(runCommand(caretAt(state, "b1", 2), "deleteBackward", undefined, ann, { time: 2000 })).state;
    state = must(runCommand(caretAt(state, "b1", 2), "deleteBackward", undefined, ann, { time: 5000 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 2, inlines: [{ text: "V" }] }], actor: agent }, { time: 6000 })).state;
    expect(render(state.doc)).toBe("<p>hkVlM</p>");
    const undone: string[] = [];
    for (let time = 8000; ; time += 1000) {
      const result = undo(state, ann, { time });
      if (!result.ok) {
        expect(result.error.code).toBe("nothing_to_undo");
        break;
      }
      state = result.value.state;
      undone.push(render(state.doc));
    }
    expect(undone).toEqual(["<p>hjkVlM</p>", "<p>hijkVlM</p>", "<p>VM</p>"]);
  });

  it("undoing typing still works after two backspaces inside it with an agent block split at its start and an agent insert (hijkl: i and j deleted, agent split@0, I, V)", () => {
    const caretAt = (state: EditorState, blockId: string, offset: number) =>
      must(applyTransaction(state, { ops: [], actor: ann, selectionAfter: { kind: "text", anchor: { blockId, offset }, head: { blockId, offset } } })).state;
    let state = stateOf("<p>|M</p>");
    state = type(state, "hijkl", 0);
    state = must(runCommand(caretAt(state, "b1", 2), "deleteBackward", undefined, ann, { time: 2000 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "split_block", blockId: "b1", offset: 0, newBlockId: "b2" }, { type: "insert_inline", blockId: "b2", offset: 0, inlines: [{ text: "I" }] }], actor: agent }, { time: 3000 })).state;
    expect(render(state.doc)).toBe("<p></p><p>IhjklM</p>");
    state = must(runCommand(caretAt(state, "b2", 3), "deleteBackward", undefined, ann, { time: 5000 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b2", offset: 3, inlines: [{ text: "V" }] }], actor: agent }, { time: 6000 })).state;
    expect(render(state.doc)).toBe("<p></p><p>IhkVlM</p>");
    const undone: string[] = [];
    for (let time = 8000; ; time += 1000) {
      const result = undo(state, ann, { time });
      if (!result.ok) {
        expect(result.error.code).toBe("nothing_to_undo");
        break;
      }
      state = result.value.state;
      undone.push(render(state.doc));
    }
    expect(undone).toEqual(["<p></p><p>IhjkVlM</p>", "<p></p><p>IhijkVlM</p>", "<p></p><p>IVM</p>"]);
  });

  it("undoing typing works after a backspace inside it and an agent insert after that (#193: 7|89, hijkl, h deleted, agent D@3)", () => {
    let state = stateOf("<p>7|89</p>");
    state = type(state, "hijkl", 0);
    state = must(applyTransaction(state, { ops: [], actor: ann, selectionAfter: { kind: "text", anchor: { blockId: "b1", offset: 2 }, head: { blockId: "b1", offset: 2 } } })).state;
    state = must(runCommand(state, "deleteBackward", undefined, ann, { time: 2000 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 3, inlines: [{ text: "D" }] }], actor: agent }, { time: 3000 })).state;
    expect(render(state.doc)).toBe("<p>7ijDkl89</p>");
    const undone: string[] = [];
    for (let time = 5000; ; time += 1000) {
      const result = undo(state, ann, { time });
      if (!result.ok) {
        expect(result.error.code).toBe("nothing_to_undo");
        break;
      }
      state = result.value.state;
      undone.push(render(state.doc));
    }
    expect(undone).toEqual(["<p>7hijDkl89</p>", "<p>7D89</p>"]);
  });

  it("redo maps past the agent's edit made after the undo", () => {
    let state = stateOf("<p>abc|</p>");
    state = type(state, "x", 0);
    state = must(undo(state, ann, { time: 1000 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "Z" }] }], actor: agent }, { time: 1100 })).state;
    state = must(redo(state, ann, { time: 1200 })).state;
    expect(render(state.doc)).toBe("<p>aZbcx</p>");
  });

  it("puts the caret back where it was, mapped past the agent's edit", () => {
    let state = stateOf("<p>hello|</p>");
    state = type(state, "!", 0);
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: "AAA " }] }], actor: agent, addToHistory: false }, { time: 100 })).state;
    state = must(undo(state, ann, { time: 200 })).state;
    expect(show(state)).toBe("<p>AAA hello|</p>");
  });

  it("undoes typing whose removed letter came back where the user's redone text and the agent's edits had been (#252)", () => {
    // The user types "hijkl", deletes its "i", types "xy" there, undoes and redoes it around the
    // agent's "W", and the agent writes "D" inside "xy". Undoing everything leaves only W and D.
    let state = stateOf("<p>7|89</p>");
    const caret = (offset: number) => must(applyTransaction(state, { ops: [], actor: ann, selectionAfter: { kind: "text", anchor: { blockId: "b1", offset }, head: { blockId: "b1", offset } } })).state;
    const agentTypes = (text: string, offset: number, time: number) => must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset, inlines: [{ text }] }], actor: agent }, { time })).state;
    state = type(state, "hijkl", 0);
    state = caret(2);
    state = must(runCommand(state, "deleteForward", undefined, ann, { time: 1000 })).state;
    state = type(state, "xy", 2000);
    state = must(undo(state, ann, { time: 3000 })).state;
    state = agentTypes("W", 2, 4000);
    state = must(redo(state, ann, { time: 5000 })).state;
    state = agentTypes("D", 3, 6000);
    expect(render(state.doc)).toBe("<p>7hxDyWjkl89</p>");
    for (const path of ["auto", "mapped"] as const) {
      let undone = state;
      for (let time = 7000; ; time += 1000) {
        const result = replay(undone, ann, "undo", { time }, path);
        if (!result.ok) break;
        undone = result.value.state;
      }
      expect(render(undone.doc)).toBe("<p>7DW89</p>");
    }
  });

  it("undoes typing whose letter the user deleted, undid and redid, after the agent wrote where the rest was deleted (#375)", () => {
    // The user types "efg" into "xy", deletes "f", undoes and redoes that, deletes "e", and the
    // agent writes "E" where "e" was. Undoing everything brings "e" and "f" back, then takes all
    // of "efg" out again and leaves the agent's "E".
    let state = stateOf("<p>xy</p>");
    const edit = (actor: Actor, op: Operation, time: number) => must(applyTransaction(state, { ops: [op], actor }, { time })).state;
    state = edit(ann, { type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "efg" }] }, 0);
    state = edit(ann, { type: "remove_inline", blockId: "b1", offset: 2, length: 1 }, 1000);
    state = must(undo(state, ann, { time: 2000 })).state;
    state = must(redo(state, ann, { time: 3000 })).state;
    state = edit(ann, { type: "remove_inline", blockId: "b1", offset: 1, length: 1 }, 4000);
    state = edit(agent, { type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "E" }] }, 5000);
    expect(render(state.doc)).toBe("<p>xEgy</p>");
    for (const path of ["auto", "mapped"] as const) {
      let undone = state;
      const steps: string[] = [];
      for (let time = 6000; ; time += 1000) {
        const result = replay(undone, ann, "undo", { time }, path);
        if (!result.ok) {
          expect(result.error.code).toBe("nothing_to_undo");
          break;
        }
        undone = result.value.state;
        steps.push(render(undone.doc));
      }
      expect(steps).toEqual(["<p>xeEgy</p>", "<p>xefEgy</p>", "<p>xEy</p>"]);
    }
  });

  describe("text the agent undoes and redoes inside the user's typing (#255)", () => {
    // The user types "abc" into "xy", and the agent writes "Z" inside it.
    const typedWithAgentZ = () => {
      let state = stateOf("<p>xy</p>");
      state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "abc" }] }], actor: ann }, { time: 0 })).state;
      return must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 2, inlines: [{ text: "Z" }] }], actor: agent }, { time: 1000 })).state;
    };
    const undoAll = (state: EditorState, actor: Actor, path: "auto" | "mapped", from: number) => {
      const steps: string[] = [];
      for (let time = from; ; time += 1000) {
        const result = replay(state, actor, "undo", { time }, path);
        if (!result.ok) {
          expect(result.error.code).toBe("nothing_to_undo");
          return steps;
        }
        state = result.value.state;
        steps.push(render(state.doc));
      }
    };

    for (const rounds of [1, 2, 3]) {
      it(`keeps the agent's text after the agent undid and redid it ${rounds} time(s)`, () => {
        let state = typedWithAgentZ();
        let time = 2000;
        for (let i = 0; i < rounds; i++) {
          state = must(undo(state, agent, { time: (time += 1000) })).state;
          state = must(redo(state, agent, { time: (time += 1000) })).state;
        }
        expect(render(state.doc)).toBe("<p>xaZbcy</p>");
        for (const path of ["auto", "mapped"] as const) expect(undoAll(state, ann, path, time + 1000)).toEqual(["<p>xZy</p>"]);
      });
    }

    it("keeps the agent's redone text and what another writer put where it had been", () => {
      const bob: Actor = { kind: "user", id: "bob" };
      let state = typedWithAgentZ();
      state = must(undo(state, agent, { time: 2000 })).state;
      state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 2, inlines: [{ text: "W" }] }], actor: bob }, { time: 2500 })).state;
      state = must(redo(state, agent, { time: 3000 })).state;
      expect(render(state.doc)).toBe("<p>xaZWbcy</p>");
      for (const path of ["auto", "mapped"] as const) expect(undoAll(state, ann, path, 4000)).toEqual(["<p>xZWy</p>"]);
    });

    it("removes the user's own text they undid and redid inside their typing, then their typing", () => {
      // The user types "abc", then "Q" inside it as a step of its own, and undoes and redoes "Q".
      let state = stateOf("<p>xy</p>");
      state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "abc" }] }], actor: ann }, { time: 0 })).state;
      state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 2, inlines: [{ text: "Q" }] }], actor: ann }, { time: 5000 })).state;
      state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 4, inlines: [{ text: "Z" }] }], actor: agent }, { time: 6000 })).state;
      state = must(undo(state, ann, { time: 7000 })).state;
      state = must(redo(state, ann, { time: 8000 })).state;
      expect(render(state.doc)).toBe("<p>xaQbZcy</p>");
      for (const path of ["auto", "mapped"] as const) expect(undoAll(state, ann, path, 9000)).toEqual(["<p>xabZcy</p>", "<p>xZy</p>"]);
    });

    it("removes the user's text when the agent's insert inside it was redone, then undone for good", () => {
      let state = typedWithAgentZ();
      state = must(undo(state, agent, { time: 2000 })).state;
      state = must(redo(state, agent, { time: 3000 })).state;
      state = must(undo(state, agent, { time: 4000 })).state;
      expect(render(state.doc)).toBe("<p>xabcy</p>");
      for (const path of ["auto", "mapped"] as const) expect(undoAll(state, ann, path, 5000)).toEqual(["<p>xy</p>"]);
    });

    it("removes the user's text that the agent deleted and put back by undo, redo and undo again", () => {
      // The undo puts back text that was inside the user's typing, so it never splits it.
      let state = must(applyTransaction(stateOf("<p>xy</p>"), { ops: [{ type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "abc" }] }], actor: ann }, { time: 0 })).state;
      state = must(applyTransaction(state, { ops: [{ type: "remove_inline", blockId: "b1", offset: 2, length: 1 }], actor: agent }, { time: 1000 })).state;
      state = must(undo(state, agent, { time: 2000 })).state;
      state = must(redo(state, agent, { time: 3000 })).state;
      state = must(undo(state, agent, { time: 4000 })).state;
      expect(render(state.doc)).toBe("<p>xabcy</p>");
      for (const path of ["auto", "mapped"] as const) expect(undoAll(state, ann, path, 5000)).toEqual(["<p>xy</p>"]);
    });

    it("keeps the agent's text and block split it undid and redid inside the user's typing", () => {
      // The agent writes "Z" and splits the paragraph before it, undoes and redoes that twice.
      let state = stateOf("<p>xy</p>");
      state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "abc" }] }], actor: ann }, { time: 0 })).state;
      state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 2, inlines: [{ text: "Z" }] }, { type: "split_block", blockId: "b1", offset: 2, newBlockId: "s" }], actor: agent }, { time: 1000 })).state;
      let time = 1000;
      for (let i = 0; i < 2; i++) {
        state = must(undo(state, agent, { time: (time += 1000) })).state;
        state = must(redo(state, agent, { time: (time += 1000) })).state;
      }
      expect(render(state.doc)).toBe("<p>xa</p><p>Zbcy</p>");
      for (const path of ["auto", "mapped"] as const) expect(undoAll(state, ann, path, time + 1000)).toEqual(["<p>x</p><p>Zy</p>"]);
    });

    it("keeps the agent's redone text after another writer removed the start of the user's typing (#519)", () => {
      // Bob removes "a" for good, so the piece before "Z" is empty when the agent undoes and redoes "Z".
      const bob: Actor = { kind: "user", id: "bob" };
      let state = typedWithAgentZ();
      state = must(applyTransaction(state, { ops: [{ type: "remove_inline", blockId: "b1", offset: 1, length: 1 }], actor: bob }, { time: 1500 })).state;
      state = must(undo(state, agent, { time: 2000 })).state;
      state = must(redo(state, agent, { time: 3000 })).state;
      expect(render(state.doc)).toBe("<p>xZbcy</p>");
      for (const path of ["auto", "mapped"] as const) expect(undoAll(state, ann, path, 4000)).toEqual(["<p>xZy</p>"]);
    });
  });

  describe("text the agent undoes and redoes after the user edited around it (#512)", () => {
    const edit = (state: EditorState, actor: Actor, op: Operation, time: number) => must(applyTransaction(state, { ops: [op], actor }, { time })).state;
    const undoAll = (state: EditorState, path: "auto" | "mapped") => {
      const steps: string[] = [];
      for (let time = 100_000; ; time += 1000) {
        const result = replay(state, ann, "undo", { time }, path);
        if (!result.ok) {
          expect(result.error.code).toBe("nothing_to_undo");
          return steps;
        }
        state = result.value.state;
        steps.push(render(state.doc));
      }
    };

    it.each(["auto", "mapped"] as const)("keeps the redone text when the user deleted the rest of their typing after it (%s)", (path) => {
      // The user types "abc", the agent writes "Z" inside it, the user deletes "bc", and the agent
      // undoes and redoes "Z": the piece of the typing after "Z" is empty when "Z" is undone.
      let state = edit(stateOf("<p>xy</p>"), ann, { type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "abc" }] }, 0);
      state = edit(state, agent, { type: "insert_inline", blockId: "b1", offset: 2, inlines: [{ text: "Z" }] }, 1000);
      state = edit(state, ann, { type: "remove_inline", blockId: "b1", offset: 3, length: 2 }, 5000);
      state = must(undo(state, agent, { time: 6000 })).state;
      state = must(redo(state, agent, { time: 7000 })).state;
      expect(render(state.doc)).toBe("<p>xaZy</p>");
      expect(undoAll(state, path)).toEqual(["<p>xaZbcy</p>", "<p>xZy</p>"]);
    });

    it.each(["auto", "mapped"] as const)("removes the user's letter deleted next to the agent's text and put back after the agent undid and redid it (%s)", (path) => {
      // The user types "abc", the agent writes "Z" inside it, the user deletes "b" next to "Z", and
      // the agent undoes and redoes "Z". Undoing the deletion puts "b" back after "Z", inside the typing.
      let state = edit(stateOf("<p>xy</p>"), ann, { type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "abc" }] }, 0);
      state = edit(state, agent, { type: "insert_inline", blockId: "b1", offset: 2, inlines: [{ text: "Z" }] }, 1000);
      state = edit(state, ann, { type: "remove_inline", blockId: "b1", offset: 3, length: 1 }, 5000);
      state = must(undo(state, agent, { time: 6000 })).state;
      state = must(redo(state, agent, { time: 7000 })).state;
      expect(render(state.doc)).toBe("<p>xaZcy</p>");
      expect(undoAll(state, path)).toEqual(["<p>xaZbcy</p>", "<p>xZy</p>"]);
    });

    it.each(["auto", "mapped"] as const)("keeps the user's text typed at the start of a block the agent split again by redo (%s)", (path) => {
      // The agent writes "Z" and splits the paragraph before it, undoes and redoes that, and the
      // user types "X" at the start of the new block. The agent's undo takes only its own text.
      let state = must(applyTransaction(stateOf("<p>abcd</p>"), { ops: [{ type: "insert_inline", blockId: "b1", offset: 2, inlines: [{ text: "Z" }] }, { type: "split_block", blockId: "b1", offset: 2, newBlockId: "s" }], actor: agent }, { time: 0 })).state;
      state = must(undo(state, agent, { time: 1000 })).state;
      state = must(redo(state, agent, { time: 2000 })).state;
      expect(render(state.doc)).toBe("<p>ab</p><p>Zcd</p>");
      state = edit(state, ann, { type: "insert_inline", blockId: "s", offset: 0, inlines: [{ text: "X" }] }, 3000);
      state = must(replay(state, agent, "undo", { time: 4000 }, path)).state;
      expect(render(state.doc)).toBe("<p>abXcd</p>");
      expect(undoAll(state, path)).toEqual(["<p>abcd</p>"]);
    });

    it.each(["auto", "mapped"] as const)("keeps the redone text that lands where the user deleted across the start of their typing (%s)", (path) => {
      // The agent writes "Z" just before the user's typing, undoes it, the user deletes "xa" across
      // that point, and the agent redoes "Z". Undoing the deletion puts "xa" back before "Z".
      let state = edit(stateOf("<p>xy</p>"), agent, { type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "Z" }] }, 0);
      state = edit(state, ann, { type: "insert_inline", blockId: "b1", offset: 2, inlines: [{ text: "abc" }] }, 1000);
      state = must(undo(state, agent, { time: 2000 })).state;
      state = edit(state, ann, { type: "remove_inline", blockId: "b1", offset: 0, length: 2 }, 5000);
      state = must(redo(state, agent, { time: 6000 })).state;
      expect(render(state.doc)).toBe("<p>Zbcy</p>");
      expect(undoAll(state, path)).toEqual(["<p>xaZbcy</p>", "<p>xZy</p>"]);
    });

    it.each(["auto", "mapped"] as const)("keeps the redone text that lands where the user deleted up to their typing, past it (%s)", (path) => {
      // As above, with "w" between "Z" and the typing: the typing's start was past "Z", not at it.
      // "Z" was before "w", so that is where "wa" goes back.
      let state = edit(stateOf("<p>xwy</p>"), agent, { type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "Z" }] }, 0);
      state = edit(state, ann, { type: "insert_inline", blockId: "b1", offset: 3, inlines: [{ text: "abc" }] }, 1000);
      state = must(undo(state, agent, { time: 2000 })).state;
      state = edit(state, ann, { type: "remove_inline", blockId: "b1", offset: 1, length: 2 }, 5000);
      state = must(redo(state, agent, { time: 6000 })).state;
      expect(render(state.doc)).toBe("<p>xZbcy</p>");
      expect(undoAll(state, path)).toEqual(["<p>xZwabcy</p>", "<p>xZwy</p>"]);
    });
  });

  describe("a block the agent split off, after undo and redo moved it in place (#568)", () => {
    it.each(["auto", "mapped"] as const)("undoes the split after the user split a block off after it and merged the next one in (%s)", (path) => {
      // The agent writes "J" and splits the paragraph before it; the user merges the next paragraph
      // into the new block. Each agent undo and redo of the split re-records a move of the block to
      // where it already is. The user then undoes the merge (splitting "cd" off after the agent's
      // block) and merges the last paragraph into "cd". The agent's undo moves its block back past
      // all that: the place of each move counts the siblings without the block, so it stays in range.
      let state = must(applyTransaction(stateOf("<p>ab</p><p>cd</p><p>ef</p>"), { ops: [{ type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "J" }] }, { type: "split_block", blockId: "b1", offset: 1, newBlockId: "s" }], actor: agent }, { time: 0 })).state;
      state = must(applyTransaction(state, { ops: [{ type: "merge_block", blockId: "b2", intoBlockId: "s" }], actor: ann }, { time: 1000 })).state;
      for (const time of [2000, 3000]) {
        state = must(undo(state, agent, { time })).state;
        state = must(redo(state, agent, { time: time + 500 })).state;
      }
      expect(render(state.doc)).toBe("<p>a</p><p>Jbcd</p><p>ef</p>");
      state = must(undo(state, ann, { time: 4000 })).state;
      state = must(applyTransaction(state, { ops: [{ type: "merge_block", blockId: "b3", intoBlockId: "b2" }], actor: ann }, { time: 5000 })).state;
      expect(render(state.doc)).toBe("<p>a</p><p>Jb</p><p>cdef</p>");
      state = must(replay(state, agent, "undo", { time: 6000 }, path)).state;
      expect(render(state.doc)).toBe("<p>ab</p><p>cdef</p>");
      state = must(undo(state, ann, { time: 7000 })).state;
      expect(render(state.doc)).toBe("<p>ab</p><p>cd</p><p>ef</p>");
    });
  });

  describe("a list item the agent indented, after the user removed and restored the item holding it (#588)", () => {
    it.each(["auto", "mapped"] as const)("puts the item back right after the restored one (%s)", (path) => {
      // The agent indents "b" under "a". The user removes "a" (and "b" with it), another user adds
      // "n" at the end, and the user undoes the removal. The agent's undo moves "b" back to just
      // after "a": the removal and the restore of "a" map the place, though "b" was inside "a".
      const bob: Actor = { kind: "user", id: "bob" };
      let state = must(runCommand(stateOf("<ul><li><p>a</p></li><li><p>b|</p></li><li><p>c</p></li></ul>"), "indent", undefined, agent, { time: 0 })).state;
      expect(render(state.doc)).toBe("<ul><li><p>a</p><ul><li><p>b</p></li></ul></li><li><p>c</p></li></ul>");
      state = must(applyTransaction(state, { ops: [{ type: "remove_block", blockId: "b2" }], actor: ann }, { time: 1000 })).state;
      state = must(applyTransaction(state, { ops: [{ type: "insert_block", parentId: "b1", index: 1, block: { id: "n", type: "list_item", children: [{ id: "np", type: "paragraph", content: [{ text: "n" }] }] } }], actor: bob }, { time: 2000 })).state;
      state = must(undo(state, ann, { time: 3000 })).state;
      expect(render(state.doc)).toBe("<ul><li><p>a</p><ul><li><p>b</p></li></ul></li><li><p>c</p></li><li><p>n</p></li></ul>");
      state = must(replay(state, agent, "undo", { time: 4000 }, path)).state;
      expect(render(state.doc)).toBe("<ul><li><p>a</p></li><li><p>b</p></li><li><p>c</p></li><li><p>n</p></li></ul>");
    });
  });

  it("drops the user's step when the agent removed its block", () => {
    let state = stateOf("<p>ab|</p><p>cd</p>");
    state = type(state, "Z", 0);
    state = must(applyTransaction(state, { ops: [{ type: "remove_block", blockId: "b1" }], actor: agent }, { time: 100 })).state;
    expect(!undo(state, ann).ok).toBe(true);
  });
});

describe("expectedBlocks", () => {
  it("rejects a transaction computed against a block that changed since", async () => {
    const { blockHash, findBlock } = await import("../src/index.ts");
    let state = stateOf("<p>ab|</p>");
    const hash = blockHash(findBlock(state.doc, "b1")!);
    state = type(state, "c", 0);
    const stale = applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: "x" }] }], actor: agent, expectedBlocks: { b1: hash } });
    expect(!stale.ok && stale.error.code).toBe("version_conflict");
    expect(!stale.ok && (stale.error.details?.block as { id: string }).id).toBe("b1");
    const fresh = applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: "x" }] }], actor: agent, expectedBlocks: { b1: blockHash(findBlock(state.doc, "b1")!) } });
    expect(fresh.ok).toBe(true);
  });

  it("guards the top-level order with $root, and container child order with the container's hash", async () => {
    const { blockHash, findBlock, topLevelHash, ROOT_KEY } = await import("../src/index.ts");
    let state = stateOf("<p>a|</p><ul><li><p>b</p></li></ul>");
    const root = topLevelHash(state.doc);
    const list = blockHash(findBlock(state.doc, "b2")!);
    // Editing text inside the list does not change the list's hash.
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b4", offset: 1, inlines: [{ text: "!" }] }], actor: ann })).state;
    expect(blockHash(findBlock(state.doc, "b2")!)).toBe(list);
    state = must(runCommand(state, "splitBlock", undefined, ann)).state;
    const insert: Operation = { type: "insert_block", parentId: null, index: 0, block: { id: "new1", type: "paragraph", content: [] } };
    const conflict = applyTransaction(state, { ops: [insert], actor: agent, expectedBlocks: { [ROOT_KEY]: root } });
    expect(!conflict.ok && conflict.error.code).toBe("version_conflict");
    expect(applyTransaction(state, { ops: [insert], actor: agent, expectedBlocks: { [ROOT_KEY]: topLevelHash(state.doc) } }).ok).toBe(true);
  });
});

describe("undo of a step nothing touched, after others undid their own edits", () => {
  it("restores the caret that another actor's removal and undo carried away and back", () => {
    let state = createState({
      doc: { blocks: [{ id: "p0", type: "paragraph", content: [{ text: "abcdefghij" }] }] },
      selection: { kind: "text", anchor: { blockId: "p0", offset: 5 }, head: { blockId: "p0", offset: 5 } },
    });
    state = must(applyTransaction(state, { ops: [{ type: "insert_block", parentId: null, index: 1, block: { id: "new", type: "paragraph", content: [] } }], actor: ann }, { time: 0 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "remove_inline", blockId: "p0", offset: 2, length: 6 }], actor: agent }, { time: 1000 })).state;
    state = must(undo(state, agent, { time: 2000 })).state;
    state = must(undo(state, ann, { time: 3000 })).state;
    expect(show(state)).toBe("<p>abcde|fghij</p>");
  });
});

describe("the caret after text that undo or redo puts back (#200, #201)", () => {
  // The user types b after 0123 and the agent C after it; the caret goes to the end. The user
  // undoes, the agent undoes its C, and the user redoes: the caret was after b, so it comes back
  // after b, on the direct path and when mapping through everything alike.
  it.each(["auto", "mapped"] as const)("redo puts the caret after the restored text when its other neighbour is gone (%s)", (path) => {
    let state = stateOf("<p>0123|</p>");
    state = type(state, "b", 0);
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 5, inlines: [{ text: "C" }] }], actor: agent }, { time: 100 })).state;
    const end = { blockId: "b1", offset: 6 };
    state = must(applyTransaction(state, { ops: [], actor: ann, selectionAfter: { kind: "text", anchor: end, head: end } })).state;
    state = must(undo(state, ann, { time: 1000 })).state;
    state = must(undo(state, agent, { time: 2000 })).state;
    expect(show(state)).toBe("<p>0123|</p>");
    state = must(replay(state, ann, "redo", { time: 3000 }, path)).state;
    expect(show(state)).toBe("<p>0123b|</p>");
  });

  // The user deletes 6 and the agent types I; the user undoes (6 comes back before I, the caret
  // stays after I). The agent undoes its I and types O at the start, before 6. The user redoes:
  // 6 goes again, and O was before the caret all along, so the caret is after O on both paths.
  it.each(["auto", "mapped"] as const)("redo keeps the caret after text inserted before the text the step put back (#220) (%s)", (path) => {
    let state = stateOf("<p>|6</p>");
    state = must(runCommand(state, "deleteForward", undefined, ann, { time: 0 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: "I" }] }], actor: agent }, { time: 100 })).state;
    expect(show(state)).toBe("<p>I|</p>");
    state = must(undo(state, ann, { time: 1000 })).state;
    state = must(undo(state, agent, { time: 2000 })).state;
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: "O" }] }], actor: agent }, { time: 3000 })).state;
    expect(render(state.doc)).toBe("<p>O6</p>");
    state = must(replay(state, ann, "redo", { time: 4000 }, path)).state;
    expect(show(state)).toBe("<p>O|</p>");
  });
});

describe("text restored just before a range the undo removes (#214)", () => {
  const agent2: Actor = { kind: "agent", id: "editor", model: "m", runId: "r2" };
  const remove = (state: EditorState, actor: Actor, offset: number, time: number) =>
    must(applyTransaction(state, { ops: [{ type: "remove_inline", blockId: "b1", offset, length: 1 }], actor }, { time })).state;

  // The user types Q after 0123bC. The agent removes b, another agent removes C, and both undo:
  // b and C are back before Q. Undoing Q removes Q only, on the direct path and when mapping alike.
  it.each(["auto", "mapped"] as const)("undo removes only the user's text, not the text another actor put back before it (%s)", (path) => {
    let state = stateOf("<p>0123bC|</p>");
    state = type(state, "Q", 0);
    state = remove(state, agent, 4, 1000);
    state = remove(state, agent2, 4, 2000);
    state = must(undo(state, agent, { time: 3000 })).state;
    state = must(undo(state, agent2, { time: 4000 })).state;
    expect(render(state.doc)).toBe("<p>0123bCQ</p>");
    state = must(replay(state, ann, "undo", { time: 5000 }, path)).state;
    expect(show(state)).toBe("<p>0123bC|</p>");
  });

  it.each(["auto", "mapped"] as const)("undo keeps the text other actors put back, each where it was (ab: a and b removed and put back) (%s)", (path) => {
    let state = stateOf("<p>ab|</p>");
    state = type(state, "Q", 0);
    state = remove(state, agent, 0, 1000);
    state = remove(state, agent2, 0, 2000);
    state = must(undo(state, agent, { time: 3000 })).state;
    state = must(undo(state, agent2, { time: 4000 })).state;
    expect(render(state.doc)).toBe("<p>abQ</p>");
    state = must(replay(state, ann, "undo", { time: 5000 }, path)).state;
    expect(show(state)).toBe("<p>ab|</p>");
  });

  // From review of #229: the user types abcd, the agent removes a (at the range start), another
  // agent removes c, a third removes b, and the agent undoes. a is the user's text again, so
  // undoing the typing removes it along with d.
  it.each(["auto", "mapped"] as const)("undo removes the user's text that another actor removed at the range start and put back (%s)", (path) => {
    const agent3: Actor = { kind: "agent", id: "checker", model: "m", runId: "r3" };
    let state = stateOf("<p>|</p>");
    state = type(state, "abcd", 0);
    state = remove(state, agent, 0, 1000);
    state = remove(state, agent2, 1, 2000);
    state = remove(state, agent3, 0, 3000);
    expect(render(state.doc)).toBe("<p>d</p>");
    state = must(undo(state, agent, { time: 4000 })).state;
    expect(render(state.doc)).toBe("<p>ad</p>");
    state = must(replay(state, ann, "undo", { time: 5000 }, path)).state;
    expect(render(state.doc)).toBe("<p></p>");
  });

  // From the history property (seeds -1061194006 and -118475777): the user types cd, the agent
  // puts L between c and d, the user undoes with the caret after d (d, then c, removed), the
  // agent undoes L, and the user redoes. The text comes back as cd, with the caret after d.
  it.each(["auto", "mapped"] as const)("redo puts typed text and the caret back in order after another actor's insert inside it came and went (%s)", (path) => {
    let state = stateOf("<p>|</p>");
    state = type(state, "cd", 0);
    state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "L" }] }], actor: agent }, { time: 100 })).state;
    const end = { blockId: "b1", offset: 3 };
    state = must(applyTransaction(state, { ops: [], actor: ann, selectionAfter: { kind: "text", anchor: end, head: end } })).state;
    state = must(undo(state, ann, { time: 1000 })).state;
    expect(render(state.doc)).toBe("<p>L</p>");
    state = must(undo(state, agent, { time: 2000 })).state;
    expect(render(state.doc)).toBe("<p></p>");
    state = must(replay(state, ann, "redo", { time: 3000 }, path)).state;
    expect(show(state)).toBe("<p>cd|</p>");
  });
});

describe("text put back at a merge's join point (#594)", () => {
  const agent2: Actor = { kind: "agent", id: "editor", model: "m", runId: "r2" };
  const apply = (state: EditorState, actor: Actor, op: Operation, time: number) => must(applyTransaction(state, { ops: [op], actor }, { time })).state;
  const removeB = (state: EditorState, time: number) => apply(state, agent2, { type: "remove_inline", blockId: "b1", offset: 1, length: 1 }, time);
  const merge = (state: EditorState, actor: Actor, time: number) => apply(state, actor, { type: "merge_block", blockId: "b2", intoBlockId: "b1" }, time);

  // Text removed from the end of a block before another block was merged into it belongs before
  // the join point. When its removal is undone it comes back there, and both the split that undoes
  // the merge and text that came from the merged block go after it.
  it.each(["auto", "mapped"] as const)("undoing the merge splits after it (%s)", (path) => {
    let state = stateOf("<p>ab</p><p>xy</p>");
    state = removeB(state, 0);
    state = merge(state, ann, 1000);
    state = must(undo(state, agent2, { time: 2000 })).state;
    expect(render(state.doc)).toBe("<p>abxy</p>");
    state = must(replay(state, ann, "undo", { time: 3000 }, path)).state;
    expect(render(state.doc)).toBe("<p>ab</p><p>xy</p>");
  });

  it.each(["auto", "mapped"] as const)("text from the merged block that undo puts back goes after it (%s)", (path) => {
    let state = stateOf("<p>ab</p><p>xy</p>");
    state = apply(state, ann, { type: "remove_inline", blockId: "b2", offset: 0, length: 1 }, 0);
    state = removeB(state, 1000);
    state = merge(state, agent, 2000);
    state = must(undo(state, agent2, { time: 3000 })).state;
    expect(render(state.doc)).toBe("<p>aby</p>");
    state = must(replay(state, ann, "undo", { time: 4000 }, path)).state;
    expect(render(state.doc)).toBe("<p>abxy</p>");
  });

  // Text a later merge brought in at the join point is past it: when the first merge is undone,
  // text put back at the start of that later block goes with it into the split-off block (#610).
  it.each(["auto", "mapped"] as const)("text from a block merged in later at the same point goes with the split-off block (%s)", (path) => {
    let state = stateOf("<p>ab</p><p></p><p>xy</p>");
    state = merge(state, ann, 0);
    state = apply(state, agent2, { type: "remove_inline", blockId: "b3", offset: 0, length: 1 }, 1000);
    state = apply(state, agent, { type: "merge_block", blockId: "b3", intoBlockId: "b1" }, 2000);
    expect(render(state.doc)).toBe("<p>aby</p>");
    state = must(replay(state, ann, "undo", { time: 3000 }, path)).state;
    expect(render(state.doc)).toBe("<p>ab</p><p>y</p>");
    state = must(replay(state, agent2, "undo", { time: 4000 }, path)).state;
    expect(render(state.doc)).toBe("<p>ab</p><p>xy</p>");
  });
});

// A removal inside the user's text splits the range her undo removes. When later removals bring
// the first piece's start up to that removed text and someone puts the text back, it lands after
// the start, inside her range, so her undo removes it too (#230).
describe("text put back where removals collapsed the first piece of a split range (#230)", () => {
  const remover = (id: string): Actor => ({ kind: "agent", id, model: "m", runId: "r1" });
  type Event = "removeA" | "removeC" | "removeB" | "undoA" | "undoC" | "typeX";
  const textOf = (state: EditorState) => render(state.doc).replace(/<\/?p>/g, "");

  /** ann types "abcd", then each event runs in order; returns the doc after ann's undo. */
  function annUndoesAfter(events: readonly Event[], path: "auto" | "mapped"): string {
    let state = stateOf("<p>|</p>");
    state = type(state, "abcd", 0);
    let time = 5000;
    const remove = (letter: string, who: string) => {
      const offset = textOf(state).indexOf(letter);
      state = must(applyTransaction(state, { ops: [{ type: "remove_inline", blockId: "b1", offset, length: 1 }], actor: remover(who) }, { time: (time += 1000) })).state;
    };
    for (const event of events) {
      if (event === "removeA") remove("a", "a1");
      else if (event === "removeC") remove("c", "a2");
      else if (event === "removeB") remove("b", "a3");
      else if (event === "undoA") state = must(replay(state, remover("a1"), "undo", { time: (time += 1000) }, path)).state;
      else if (event === "undoC") state = must(replay(state, remover("a2"), "undo", { time: (time += 1000) }, path)).state;
      else state = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "b1", offset: 0, inlines: [{ text: "X" }] }], actor: remover("a4") }, { time: (time += 1000) })).state;
    }
    return textOf(must(replay(state, ann, "undo", { time: (time += 1000) }, path)).state);
  }

  it.each(["auto", "mapped"] as const)("undoes the text another actor put back at the collapsed start (%s)", (path) => {
    expect(annUndoesAfter(["removeA", "removeC", "removeB", "undoC"], path)).toBe("");
  });

  /** Every order of these events where each removal comes in order and each undo after its removal. */
  function orders(events: readonly Event[]): Event[][] {
    const all = (rest: readonly Event[]): Event[][] => (rest.length <= 1 ? [[...rest]] : rest.flatMap((event, i) => all([...rest.slice(0, i), ...rest.slice(i + 1)]).map((tail) => [event, ...tail])));
    return all(events).filter((order) => {
      const at = (event: Event) => order.indexOf(event);
      return at("removeA") < at("removeC") && at("removeC") < at("removeB") && at("undoC") > at("removeC") && (!order.includes("undoA") || at("undoA") > at("removeA"));
    });
  }

  // a1's undo, then a2's, both after the last removal, puts "c" back before "a" and ann's undo
  // then conflicts: a separate bug, #682.
  const isRestoreOrderBug = (order: readonly Event[]) => {
    const at = (event: Event) => order.indexOf(event);
    return order.includes("undoA") && at("removeB") < at("undoA") && at("undoA") < at("undoC") && !(at("typeX") > at("removeB") && at("typeX") < at("undoA"));
  };

  it.each(["auto", "mapped"] as const)("undoes all of ann's text in every order of the removals, undos and another actor's typing at the start (%s)", (path) => {
    const wrong: string[] = [];
    for (const events of [["removeA", "removeC", "removeB", "undoC", "typeX"], ["removeA", "removeC", "removeB", "undoC", "undoA"], ["removeA", "removeC", "removeB", "undoC", "undoA", "typeX"]] as Event[][]) {
      for (const order of orders(events)) {
        if (isRestoreOrderBug(order)) continue;
        const left = annUndoesAfter(order, path);
        if (left !== (order.includes("typeX") ? "X" : "")) wrong.push(`${order.join(",")} -> ${left}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

// Another actor's text splits the range an undo covers, and a split and a merge can then put its
// pieces in one block in another order. The pieces are still removed one after another, so each
// must be taken from the end of the block backwards, wherever it came from (#697).
describe("undo of text whose pieces changed order in one block (#697)", () => {
  /** ann types "ab", the agent writes X between, splits before "b" and joins the first block after the second. */
  function reordered(): EditorState {
    let state = type(stateOf("<p>|</p>"), "ab", 0);
    const ops: Operation[] = [
      { type: "insert_inline", blockId: "b1", offset: 1, inlines: [{ text: "X" }] },
      { type: "split_block", blockId: "b1", offset: 2, newBlockId: "s" },
      { type: "merge_block", blockId: "b1", intoBlockId: "s" },
    ];
    for (const [i, op] of ops.entries()) state = must(applyTransaction(state, { ops: [op], actor: agent }, { time: 1000 * (i + 1) })).state;
    expect(render(state.doc)).toBe("<p>baX</p>");
    return state;
  }

  it.each(["auto", "mapped"] as const)("removes the user's text and keeps the agent's, and redo puts it back (%s)", (path) => {
    let state = reordered();
    state = must(replay(state, ann, "undo", { time: 5000 }, path)).state;
    expect(render(state.doc)).toBe("<p>X</p>");
    state = must(replay(state, ann, "redo", { time: 6000 }, path)).state;
    expect(render(state.doc)).toBe("<p>baX</p>");
  });
});

// Undoing a step elsewhere puts the caret back where it was, around the changes made since. A step
// undone and redone in between must not move it past the text it was next to (#1100).
describe("the caret after undoing a step elsewhere (#1100)", () => {
  type Change = "undo" | "redo" | "agent undoes" | "agent removes the first letter" | "add a block" | readonly [text: string, offset: number, actor: Actor];

  /** ann's caret is after "z" when she adds a block; then these changes, then ann undoes until the block is gone. */
  function afterUndoing(changes: readonly Change[], path: "auto" | "mapped"): string {
    let state = stateOf("<p>z|</p>");
    let time = 0;
    const does = (op: Operation, actor: Actor, selectionAfter = state.selection!) => {
      state = must(applyTransaction(state, { ops: [op], actor, ...(actor === ann ? { selectionAfter } : {}) }, { time: (time += 1000) })).state;
    };
    const addBlock = (id: string) => does({ type: "insert_block", parentId: null, index: state.doc.blocks.length, block: { id, type: "paragraph", content: [{ text: id }] } }, ann);
    addBlock("first");
    for (const change of changes) {
      if (change === "undo" || change === "redo") state = must(replay(state, ann, change, { time: (time += 1000) }, path)).state;
      else if (change === "agent undoes") state = must(undo(state, agent, { time: (time += 1000) })).state;
      else if (change === "agent removes the first letter") does({ type: "remove_inline", blockId: "b1", offset: 0, length: 1 }, agent);
      else if (change === "add a block") addBlock("second");
      else {
        const caret = { blockId: "b1", offset: change[1] + change[0].length };
        does({ type: "insert_inline", blockId: "b1", offset: change[1], inlines: [{ text: change[0] }] }, change[2], { kind: "text", anchor: caret, head: caret });
      }
    }
    while (state.doc.blocks.some((block) => block.id === "first")) state = must(replay(state, ann, "undo", { time: (time += 1000) }, path)).state;
    return show(state);
  }

  const sessions: readonly (readonly [Change[], string])[] = [
    [["agent removes the first letter", ["c", 0, ann], "undo", "agent undoes", ["F", 0, agent], "redo"], "<p>Fz|</p>"],
    [[["b", 0, ann], "undo", "agent removes the first letter", "redo", "agent undoes", ["G", 0, agent]], "<p>Gz|</p>"],
    [[["b", 0, ann], "undo", ["e", 0, ann], "undo", "agent removes the first letter", "redo", "agent undoes", ["j", 2, ann], ["K", 3, agent], "add a block"], "<p>z|K</p>"],
  ];
  it.each(sessions.flatMap(([changes, expected]) => (["auto", "mapped"] as const).map((path) => ({ changes, expected, path }))))("stays after the letter it was after: $expected ($path)", ({ changes, expected, path }) => {
    expect(afterUndoing(changes, path)).toBe(expected);
  });
});
