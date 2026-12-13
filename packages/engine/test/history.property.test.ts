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
const blockTexts = (state: EditorState) => [...textBlocks(state.doc)].map(textOf).join("|");

/** The letters of `from` with one of each letter in `letters` taken out. */
function without(from: string, letters: string): string {
  let left = from;
  for (const letter of letters) left = left.replace(letter, "");
  return left;
}

/** Random user and agent edits from a seed, then undo of every user step: only the user's edits go. */
function checkUndoPerActor(seed: number, steps: number, userEdits: UserEdits = "wide", agentEdits: AgentEdits = "later", trace?: string[], path: "auto" | "mapped" = "auto"): void {
  const r = randomFrom(seed);
  // Digits are the starting text, lowercase is typed by the user, uppercase is inserted by the agent.
  let state = createState({ doc: parse("<p>0123</p><p>456</p><p>789</p>").doc });
  const initial = allText(state);
  // The letters of the agent's steps that are applied.
  let agentLetters = "";
  // Agent letters the user deleted or put back: the agent may have undone or redone them since,
  // so they can't be counted exactly.
  const userTouched = new Set<string>();
  const noteUser = (before: EditorState, what: string) => {
    for (const letter of [...without(uppercase(allText(before)), uppercase(allText(state))), ...without(uppercase(allText(state)), uppercase(allText(before)))]) userTouched.add(letter);
    trace?.push(`user ${what} -> ${blockTexts(state)}`);
  };
  let agentSplit = false;
  let time = 0;
  // An agent undo or redo: it leaves everyone else's text as it is.
  const agentReplay = (mode: "undo" | "redo"): boolean => {
    const before = allText(state);
    const result = (mode === "undo" ? undo : redo)(state, agent, { time: (time += 10) });
    if (!result.ok) {
      trace?.push(`agent ${mode} -> ${result.error.code}`);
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
    trace?.push(`agent ${mode} -> ${blockTexts(state)}`);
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
        noteUser(was, `deletes ${block.id}:${offset}-${end}`);
        continue;
      }
      if (roll === 1) {
        // The user undoes or redoes mid-run.
        const mode = r.chance(0.5) ? "undo" : "redo";
        const result = (mode === "undo" ? undo : redo)(state, user, { time });
        if (result.ok) state = result.value.state;
        else expect(result.error.code).toBe(`nothing_to_${mode}`);
        noteUser(was, mode);
        continue;
      }
      const caret = { blockId: block.id, offset };
      state = must(applyTransaction(state, { ops: [], actor: user, selectionAfter: { kind: "text", anchor: caret, head: caret } }));
      const command = r.pick(["insertText", "insertText", "deleteBackward", "deleteForward"] as const);
      const words = userEdits === "wide" ? ["a", "b", "cd", "efg", "hijkl"] : ["a", "b", "cd"];
      const args = command === "insertText" ? { text: r.pick(words) } : undefined;
      const result = runCommand(state, command, args, user, { time });
      if (result.ok) state = result.value.state;
      else expect(result.error.code).toBe("command_not_applicable");
      noteUser(was, `${command}${args ? ` "${args.text}"` : ""} at ${block.id}:${offset}`);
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
      trace?.push(`agent writes ${letter}${splits ? " and splits" : ""} at ${block.id}:${offset} -> ${blockTexts(state)}`);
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
    const undone = replay(state, user, "undo", { time: (time += 1000) }, path);
    if (!undone.ok) {
      expect(undone.error.code).toBe("nothing_to_undo");
      break;
    }
    state = undone.value.state;
    trace?.push(`user undo -> ${blockTexts(state)}`);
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
    fc.assert(fc.property(fc.integer(), fc.integer({ min: 1, max: 80 }), (seed, steps) => checkUndoPerActor(seed, steps)), { numRuns: propertyRuns() });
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

// TEMPORARY (#512 diagnosis, removed before review): sweeps seeds under each fix switch and logs
// the failures with a trace of the smallest one, so CI shows what still fails.
describe("diagnose #512", () => {
  it("sweeps", async () => {
    const { rebaseExperiment } = await import("../src/rebase.ts");
    const off = { emptyJoin: false, neverJoin: false, mirrorWaitingSplit: false, mirrorSplitMoves: false } as const;
    const variants: Record<string, typeof rebaseExperiment> = {
      main: { ...off },
      emptyJoin: { ...off, emptyJoin: true },
      neverJoin: { ...off, neverJoin: true },
      "emptyJoin+precise": { ...off, emptyJoin: true, mirrorWaitingSplit: "precise" },
      "neverJoin+precise": { ...off, neverJoin: true, mirrorWaitingSplit: "precise" },
      "neverJoin+precise+splitMoves": { ...off, neverJoin: true, mirrorWaitingSplit: "precise", mirrorSplitMoves: true },
      "emptyJoin+precise+splitMoves": { ...off, emptyJoin: true, mirrorWaitingSplit: "precise", mirrorSplitMoves: true },
      "neverJoin+splitMoves": { ...off, neverJoin: true, mirrorSplitMoves: true },
    };
    const saved = { ...rebaseExperiment };
    const firstLine = (error: unknown) => String(error instanceof Error ? error.message : error).split("\n")[0]!.slice(0, 160);
    const issueSeeds = [[57, 40], [102, 40], [192, 40], [315, 40], [771, 20], [343, 40], [1374, 20], [1687, 20], [1884, 20], [2280, 20]] as const;
    const pinned: [number, number, UserEdits, AgentEdits][] = [[948864401, 25, "narrow", "inserts"], [-1358018245, 12, "wide", "inserts"], [565026580, 21, "wide", "inserts"], [2130617626, 27, "wide", "inserts"], [-1447817203, 30, "wide", "inserts"], [-967591333, 57, "wide", "inserts"], [0, 74, "wide", "replays"], [-1013502031, 7, "wide", "replays"]];
    try {
      for (const [name, flags] of Object.entries(variants)) {
        Object.assign(rebaseExperiment, flags);
        const lines: string[] = [];
        const fails = (run: () => void) => {
          try {
            run();
            return null;
          } catch (error) {
            return firstLine(error);
          }
        };
        lines.push(`issue seeds: ${issueSeeds.map(([seed, steps]) => `${seed}:${fails(() => checkUndoPerActor(seed, steps)) ? "FAIL" : "ok"}`).join(" ")}`);
        lines.push(`pinned: ${pinned.map(([seed, steps, u, a]) => `${seed}:${fails(() => checkUndoPerActor(seed, steps, u, a)) ?? "ok"}`).join(" ")}`);
        const directFails: string[] = [];
        for (let i = 0; i < 2000; i++) {
          const seed = Math.imul(i + 1, 2654435761) | 0;
          const steps = 1 + (i % 30);
          const message = fails(() => checkDirectPathMatchesMapped(seed, steps));
          if (message) directFails.push(`(${seed}, ${steps}) ${message}`);
        }
        lines.push(`direct path: ${directFails.length} of 2000 fail${directFails.slice(0, 5).map((f) => `\n    ${f}`).join("")}`);
        const failures: { seed: number; steps: number; message: string; mapped: string | null }[] = [];
        for (let i = 0; i < 4000; i++) {
          const seed = Math.imul(i + 7, 2246822519) | 0;
          const steps = 1 + (i % 80);
          const message = fails(() => checkUndoPerActor(seed, steps));
          if (!message) continue;
          // The smallest prefix of the run that fails: runs with fewer steps make the same edits.
          let least = steps;
          for (let k = 1; k < steps; k++) {
            if (fails(() => checkUndoPerActor(seed, k))) {
              least = k;
              break;
            }
          }
          failures.push({ seed, steps: least, message: fails(() => checkUndoPerActor(seed, least))!, mapped: fails(() => checkUndoPerActor(seed, least, "wide", "later", undefined, "mapped")) });
        }
        lines.push(`property: ${failures.length} of 4000 fail`);
        failures.sort((a, b) => a.steps - b.steps);
        for (const f of failures.slice(0, 12)) lines.push(`    (${f.seed}, ${f.steps}) auto: ${f.message} | mapped: ${f.mapped ?? "ok"}`);
        if (name === "neverJoin+precise+splitMoves") {
          for (const f of failures.slice(0, 10)) {
            const trace: string[] = [];
            fails(() => checkUndoPerActor(f.seed, f.steps, "wide", "later", trace));
            lines.push(`  trace (${f.seed}, ${f.steps}):${trace.map((t) => `\n      ${t}`).join("")}`);
          }
        }
        console.log(`#512 variant ${name}\n  ${lines.join("\n  ")}`);
      }
    } finally {
      Object.assign(rebaseExperiment, saved);
    }
  }, 600_000);
});
