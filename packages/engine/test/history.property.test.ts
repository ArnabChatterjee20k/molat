import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, createState, discardHistoryStep, redo, runCommand, textBlocks, undo } from "../src/index.ts";
import type { Actor, Block, EditorState } from "../src/index.ts";
import { replay } from "../src/commands.ts";
import { parse } from "./doc-text.ts";

const user: Actor = { kind: "user", id: "ann" };
const agent: Actor = { kind: "agent", id: "writer" };

function randomFrom(seed: number) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
  return {
    int: (max: number) => Math.floor(next() * (max + 1)),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
    chance: (p: number) => next() < p,
  };
}

const textOf = (block: Block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");
const allText = (state: EditorState) => [...textBlocks(state.doc)].map(textOf).join("");

function must(result: { ok: true; value: { state: EditorState } } | { ok: false; error: { code: string; message: string } }): EditorState {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value.state;
}

/**
 * The user edits each property run makes. "wide" types longer words, deletes selections and
 * undoes or redoes mid-run; "narrow" is the original mix, kept so its recorded seeds still replay.
 */
type UserEdits = "wide" | "narrow";

/**
 * The agent edits each property run makes. "later" has the agent undo its last step, and
 * sometimes redo it, at any point, after the user edited around its text (#512); "replays" has it
 * undo and redo only right after writing (#255); "inserts" only inserts. The older modes are kept
 * so the seeds recorded with them still replay.
 */
type AgentEdits = "later" | "replays" | "inserts";

const uppercase = (text: string) => text.replace(/[^A-Z]/g, "");
const sorted = (text: string) => [...text].sort().join("");

/** The letters of `from` with one of each letter in `letters` taken out. */
function without(from: string, letters: string): string {
  let left = from;
  for (const letter of letters) left = left.replace(letter, "");
  return left;
}

/** Random user and agent edits from a seed, then undo of every user step: only the user's edits go. */
function checkUndoPerActor(seed: number, steps: number, userEdits: UserEdits = "wide", agentEdits: AgentEdits = "later"): void {
  const r = randomFrom(seed);
  // Digits are the starting text, lowercase is typed by the user, uppercase is inserted by the agent.
  let state = createState({ doc: parse("<p>0123</p><p>456</p><p>789</p>").doc });
  const initial = allText(state);
  // The letters of the agent's steps that are applied.
  let agentLetters = "";
  // Agent letters the user deleted or put back: the agent may have undone or redone them since,
  // so they can't be counted exactly.
  const userTouched = new Set<string>();
  const noteUser = (before: EditorState) => {
    for (const letter of [...without(uppercase(allText(before)), uppercase(allText(state))), ...without(uppercase(allText(state)), uppercase(allText(before)))]) userTouched.add(letter);
  };
  let agentSplit = false;
  let time = 0;
  // An agent undo or redo: it leaves everyone else's text as it is.
  const agentReplay = (mode: "undo" | "redo"): boolean => {
    const before = allText(state);
    const result = (mode === "undo" ? undo : redo)(state, agent, { time: (time += 10) });
    if (!result.ok) {
      if (result.error.code !== `${mode}_conflict`) expect(result.error.code).toBe(`nothing_to_${mode}`);
      else {
        // A conflict only when the user deleted everything the step wrote: the step is dropped.
        expect((result.error.details?.cause as { code?: string } | undefined)?.code).toBe("target_gone");
        state = discardHistoryStep(state, agent, mode);
      }
      return false;
    }
    state = result.value.state;
    const after = allText(state);
    expect(sorted(after.replace(/[A-Z]/g, ""))).toBe(sorted(before.replace(/[A-Z]/g, "")));
    agentLetters = without(agentLetters, without(uppercase(before), uppercase(after))) + without(uppercase(after), uppercase(before));
    return true;
  };
  for (let i = 0; i < steps; i++) {
    time += r.pick([50, 100, 400, 2000]);
    const blocks = [...textBlocks(state.doc)];
    const block = r.pick(blocks);
    const offset = r.int(textOf(block).length);
    if (r.chance(0.5)) {
      const was = state;
      const roll = userEdits === "wide" ? r.int(9) : -1;
      if (roll === 0 && textOf(block).length > offset) {
        // The user selects text in one block and deletes it.
        const end = offset + 1 + r.int(textOf(block).length - offset - 1);
        state = must(applyTransaction(state, { ops: [], actor: user, selectionAfter: { kind: "text", anchor: { blockId: block.id, offset }, head: { blockId: block.id, offset: end } } }));
        const result = runCommand(state, "deleteBackward", undefined, user, { time });
        if (result.ok) state = result.value.state;
        else expect(result.error.code).toBe("command_not_applicable");
        noteUser(was);
        continue;
      }
      if (roll === 1) {
        // The user undoes or redoes mid-run.
        const mode = r.chance(0.5) ? "undo" : "redo";
        const result = (mode === "undo" ? undo : redo)(state, user, { time });
        if (result.ok) state = result.value.state;
        else if (result.error.code === `${mode}_conflict`) {
          // The agent undid the text the step changed (agent letters the user deleted): the step is dropped.
          expect((result.error.details?.cause as { code?: string } | undefined)?.code).toBe("target_gone");
          state = discardHistoryStep(state, user, mode);
        } else expect(result.error.code).toBe(`nothing_to_${mode}`);
        noteUser(was);
        continue;
      }
      const caret = { blockId: block.id, offset };
      state = must(applyTransaction(state, { ops: [], actor: user, selectionAfter: { kind: "text", anchor: caret, head: caret } }));
      const command = r.pick(["insertText", "insertText", "deleteBackward", "deleteForward"] as const);
      const words = userEdits === "wide" ? ["a", "b", "cd", "efg", "hijkl"] : ["a", "b", "cd"];
      const result = runCommand(state, command, command === "insertText" ? { text: r.pick(words) } : undefined, user, { time });
      if (result.ok) state = result.value.state;
      else expect(result.error.code).toBe("command_not_applicable");
      noteUser(was);
    } else {
      const later = agentEdits === "later" ? r.int(9) : -1;
      if (later === 0 || later === 1) {
        // The agent undoes its last step and, on 0, redoes it straight away, once or twice.
        const modes = later === 0 ? (["undo", "redo"] as const) : (["undo"] as const);
        for (let round = 0, rounds = later === 0 ? 1 + r.int(2) : 1; round < rounds; round++) {
          for (const mode of modes) if (!agentReplay(mode)) break;
        }
        continue;
      }
      const letter = String.fromCharCode(65 + (i % 26));
      agentLetters += letter;
      const splits = !r.chance(0.8);
      agentSplit ||= splits;
      const ops = !splits
        ? [{ type: "insert_inline" as const, blockId: block.id, offset, inlines: [{ text: letter }] }]
        : [{ type: "insert_inline" as const, blockId: block.id, offset, inlines: [{ text: letter }] }, { type: "split_block" as const, blockId: block.id, offset, newBlockId: `s${i}` }];
      state = must(applyTransaction(state, { ops, actor: agent }, { time }));
      const roll = agentEdits === "replays" ? r.int(4) : -1;
      // The agent undoes what it just wrote, then redoes it (roll 0, once or a few times) or leaves
      // it undone (roll 1). Steps it wrote close together are one step, so the letters an undo or
      // redo takes out or puts back are read from the text.
      const replays = roll === 0 ? Array.from({ length: 1 + r.int(2) }, () => ["undo", "redo"] as const).flat() : roll === 1 ? (["undo"] as const) : [];
      for (const mode of replays) {
        const before = allText(state);
        state = must((mode === "undo" ? undo : redo)(state, agent, { time: (time += 10) }));
        const after = allText(state);
        expect(sorted(after.replace(/[A-Z]/g, ""))).toBe(sorted(before.replace(/[A-Z]/g, "")));
        agentLetters = without(agentLetters, without(uppercase(before), uppercase(after))) + without(uppercase(after), uppercase(before));
      }
    }
  }
  for (let guard = 0; ; guard++) {
    expect(guard).toBeLessThan(500);
    const undone = undo(state, user, { time: (time += 1000) });
    if (!undone.ok) {
      expect(undone.error.code).toBe("nothing_to_undo");
      break;
    }
    state = undone.value.state;
  }
  const text = allText(state);
  // None of the user's text is left, and all of the agent's applied text is.
  expect(text.replace(/[a-z]/g, "")).toBe(text);
  const counted = (letters: string) => [...letters].filter((letter) => !userTouched.has(letter)).join("");
  expect(sorted(counted(uppercase(text)))).toBe(sorted(counted(agentLetters)));
  // The starting text is back. Its order is exact unless the agent split blocks: then a merge
  // the user undoes may have had its text spread over several blocks by the agent.
  if (agentSplit) expect(sorted(text.replace(/[A-Z]/g, ""))).toBe(sorted(initial));
  else expect(text.replace(/[A-Z]/g, "")).toBe(initial);
}

describe("undo per actor (property)", () => {
  it("undoing all of the user's steps removes exactly the user's edits and keeps everything the agent wrote and did not undo", () => {
    fc.assert(fc.property(fc.integer(), fc.integer({ min: 1, max: 80 }), (seed, steps) => checkUndoPerActor(seed, steps)), {
      numRuns: propertyRuns(),
      // A letter that went into another line, with undo and redo since: undo said that nothing was left of it.
      examples: [[-49967918, 71]],
    });
  }, 60_000);

  // Counterexamples found by the property, kept as fixed cases.
  it.each([[948864401, 25]])("seed %i, %i steps, narrow user edits (#155)", (seed, steps) => checkUndoPerActor(seed, steps, "narrow", "inserts"));
  it.each([
    [-1358018245, 12], // user text left behind
    [565026580, 21], // undo_conflict
    [2130617626, 27], // agent text lost
  ])("seed %i, %i steps, wide user edits (#193)", (seed, steps) => checkUndoPerActor(seed, steps, "wide", "inserts"));
  it.each([[-1447817203, 30]])("seed %i, %i steps, wide user edits (#252)", (seed, steps) => checkUndoPerActor(seed, steps, "wide", "inserts"));
  it.each([[-967591333, 57]])("seed %i, %i steps, wide user edits (#375)", (seed, steps) => checkUndoPerActor(seed, steps, "wide", "inserts"));
  it.each([
    [0, 74], // agent text lost
    [-1013502031, 7], // undo_conflict
  ])("seed %i, %i steps, the agent undoes and redoes (#255)", (seed, steps) => checkUndoPerActor(seed, steps, "wide", "replays"));
  it.each([
    [57, 40], // agent text lost
    [102, 40],
    [192, 40],
    [315, 40],
    [771, 20], // undo_conflict
    [343, 40], // undo_conflict
    [1687, 20],
    [1884, 20],
    [-1995971439, 12], // user text left behind: a letter deleted next to the agent's text
    [998022668, 14], // undo_conflict
    [-1906948128, 18], // user text left behind after redone block splits
    [1618573278, 19],
    [-1876227501, 11], // the user's redo of deleting a letter the agent has since undone: target_gone
    [605236693, 19], // invalid_operation: the agent's undo moved its split-off block past the end (#568)
    [-1697904467, 15], // user text left behind: text restored at a merge's join point went after text merged in (#594)
    [1919002724, 46], // a letter put back right after the one an undo takes out: only the latter goes (#682)
    [333353557, 53], // user text left behind: text removed after a split took it out of the block merged into counted as before the join point (#594)
    [-1682063123, 42], // undo_conflict: text removed from a block that was split before the merge counted as before the join point (#594)
    [1583786309, 38], // user text left behind: text put back at a join point an undone later merge had cleared (#594)
    [-1925165494, 39], // a removal that had nothing left to remove came back with text put in there since (#863)
    [-1630942273, 45], // the same (#863)
    [-637314756, 66], // user text left behind: text from a merged block went before text put back from the block it joined, after a split moved both (#594)
    [-1282794740, 62], // undo_conflict: text put back where a later merge joined at the same point stayed before an undone merge's split (#610)
    [-1122019253, 60], // undo_conflict: the same, with the later merge undoing an agent's split (#610)
    [-901118030, 26], // user text left behind: the same, after an agent's split moved both merges' text to another block (#610)
    [-348158022, 45], // undo_conflict: a split and a merge put the pieces of the user's text in one block in another order (#697)
    [1789548084, 43], // undo_conflict: a line split and joined many times, and most of that undone (#817)
  ])("seed %i, %i steps, the agent undoes and redoes after the user edited around its text (#512)", (seed, steps) => checkUndoPerActor(seed, steps));
});

describe("history performance", () => {
  // Timing bounds are for local runs; CI machines vary too much.
  it.skipIf(!!process.env.CI)("typing stays fast while an agent has 200 steps of 200 ops", () => {
    const blocks: Block[] = [];
    for (let i = 0; i < 2000; i++) blocks.push({ id: `p${i}`, type: "paragraph", content: [{ text: `Paragraph ${i}.` }] });
    let state = createState({ doc: { blocks }, selection: { kind: "text", anchor: { blockId: "p0", offset: 0 }, head: { blockId: "p0", offset: 0 } } });
    for (let s = 0; s < 200; s++) {
      const ops = [];
      for (let o = 0; o < 200; o++) ops.push({ type: "insert_inline" as const, blockId: `p${1 + ((s * 7 + o) % 1999)}`, offset: 0, inlines: [{ text: "a" }] });
      state = must(applyTransaction(state, { ops, actor: agent }, { time: s * 1000 }));
    }
    const times: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      const typed = runCommand(state, "insertText", { text: "x" }, user, { time: 300_000 + i * 50 });
      if (!typed.ok) throw new Error(typed.error.message);
      state = typed.value.state;
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)]!;
    expect(p95).toBeLessThan(8);
    // Undo maps the step past everything after it, only when it runs: here a 100-keystroke typing
    // step past 40,000 agent ops. A one-off action, so the bound is looser than for a keystroke.
    for (let s = 0; s < 200; s++) {
      const ops = [];
      for (let o = 0; o < 200; o++) ops.push({ type: "insert_inline" as const, blockId: `p${1 + ((s * 7 + o) % 1999)}`, offset: 0, inlines: [{ text: "b" }] });
      state = must(applyTransaction(state, { ops, actor: agent }, { time: 400_000 + s }));
    }
    // Undo is a pure function of the state: the fastest of three runs keeps machine noise out.
    let undoTime = Infinity;
    for (let run = 0; run < 3; run++) {
      const start = performance.now();
      must(undo(state, user));
      undoTime = Math.min(undoTime, performance.now() - start);
    }
    expect(undoTime).toBeLessThan(250);
    console.log(`typing p95 ${p95.toFixed(2)} ms with 200x200 agent history; undo past 40,000 agent ops ${undoTime.toFixed(1)} ms`);
    // Undo still works, and undoes all the typing in its groups.
    while (undo(state, user).ok) state = must(undo(state, user));
    expect(textOf(state.doc.blocks[0]!)).toBe("Paragraph 0.");
  });

  it("the direct path for steps nothing touched since gives what mapping through everything gives", () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer({ min: 1, max: 30 }), checkDirectPathMatchesMapped),
      {
        numRuns: propertyRuns(),
        // Counterexamples found by the property, kept as fixed cases (#200, #201, #214, #220).
        examples: [
          [98483612, 6],
          [-1448883599, 7],
          [133601688, 17],
          [-2142416010, 20],
          [-118475777, 16],
          [-1061194006, 15],
          [0, 29], // a move's target mapped past its own block's merge and split (#568)
          [86062650, 12], // steps undone and redone since moved the caret on one path only (#1100)
        ],
      },
    );
  });
});

/** Random user and agent edits from a seed, undoing and redoing on the way: the direct path and mapping agree on the doc and the selection. */
function checkDirectPathMatchesMapped(seed: number, steps: number): void {
  const r = randomFrom(seed);
  let state = createState({ doc: parse("<p>0123</p><p>456</p><p>789</p>").doc });
  let time = 0;
  const both = (mode: "undo" | "redo") => {
    const auto = replay(state, user, mode, { time });
    const mapped = replay(state, user, mode, { time }, "mapped");
    expect(auto.ok).toBe(mapped.ok);
    if (!auto.ok || !mapped.ok) return null;
    expect(auto.value.state.doc).toEqual(mapped.value.state.doc);
    expect(auto.value.state.selection).toEqual(mapped.value.state.selection);
    return auto.value.state;
  };
  for (let i = 0; i < steps; i++) {
    time += r.pick([50, 100, 400, 2000]);
    const blocks = [...textBlocks(state.doc)];
    const block = r.pick(blocks);
    const offset = r.int(textOf(block).length);
    const roll = r.int(9);
    if (roll === 0) {
      // A step away from the caret: the user adds a block at the end with the caret elsewhere.
      const caret = { blockId: block.id, offset };
      state = must(applyTransaction(state, { ops: [], actor: user, selectionAfter: { kind: "text", anchor: caret, head: caret } }));
      const block2 = { id: `u${i}`, type: "paragraph", content: [{ text: "u" }] };
      state = must(applyTransaction(state, { ops: [{ type: "insert_block", parentId: null, index: state.doc.blocks.length, block: block2 }], actor: user, selectionAfter: { kind: "text", anchor: caret, head: caret } }, { time }));
    } else if (roll <= 3) {
      const caret = { blockId: block.id, offset };
      state = must(applyTransaction(state, { ops: [], actor: user, selectionAfter: { kind: "text", anchor: caret, head: caret } }));
      const command = r.pick(["insertText", "insertText", "deleteBackward", "deleteForward", "splitBlock"] as const);
      const result = runCommand(state, command, command === "insertText" ? { text: r.pick(["a", "b", "cd"]) } : undefined, user, { time });
      if (result.ok) state = result.value.state;
    } else if (roll === 6 && textOf(block).length > offset) {
      // The agent removes a range, which collapses positions inside it until it is undone.
      const length = 1 + r.int(textOf(block).length - offset - 1);
      state = must(applyTransaction(state, { ops: [{ type: "remove_inline", blockId: block.id, offset, length }], actor: agent }, { time }));
    } else if (roll <= 6) {
      const letter = String.fromCharCode(65 + (i % 26));
      const ops = r.chance(0.8)
        ? [{ type: "insert_inline" as const, blockId: block.id, offset, inlines: [{ text: letter }] }]
        : [{ type: "insert_inline" as const, blockId: block.id, offset, inlines: [{ text: letter }] }, { type: "split_block" as const, blockId: block.id, offset, newBlockId: `s${i}` }];
      state = must(applyTransaction(state, { ops, actor: agent }, { time }));
    } else if (roll === 9 && r.chance(0.5)) {
      // The agent undoes its own last step, so later links mirror each other.
      const undone = undo(state, agent, { time });
      if (undone.ok) state = undone.value.state;
    } else {
      state = both(roll === 7 ? "undo" : "redo") ?? state;
    }
  }
  for (let guard = 0; guard < 100; guard++) {
    const next = both("undo");
    if (!next) break;
    state = next;
  }
}

