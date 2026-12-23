import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, createState, runCommand, textBlocks, undo } from "../src/index.ts";
import type { Actor, Block, Doc, EditorState, Operation } from "../src/index.ts";
import { replay, replayAroundLater } from "../src/commands.ts";
import { fail } from "../src/result.ts";
import { historyOf, logRange } from "../src/history.ts";
import { parse } from "./doc-text.ts";

// Undo and redo that move the later edits back past the step (#118). Every character typed is
// unique, so the result can be checked on its own: the step's text goes, the text it removed
// comes back in its old order, and the later edits stay.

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

function must(result: { ok: true; value: { state: EditorState } } | { ok: false; error: { code: string; message: string } }): EditorState {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value.state;
}

/** The linear path's result for the actor's top step, or null when it leaves the step to mapping. */
function linear(state: EditorState, mode: "undo" | "redo", time: number) {
  const stacks = historyOf(state.history, user);
  const step = (mode === "undo" ? stacks.undo : stacks.redo).at(-1);
  if (!step) return null;
  const conflict = (cause: { code: string; message: string }) => fail(`${mode}_conflict`, "conflict", "", { cause });
  return replayAroundLater(state, user, mode, { time }, step, logRange(state.history, step.start, step.end), logRange(state.history, step.end), conflict);
}

const charsOf = (doc: Doc) => [...textBlocks(doc)].map(textOf).join("");

/** Each character with the block it is in. */
function blocksOf(doc: Doc): Map<string, string> {
  const blocks = new Map<string, string>();
  for (const block of textBlocks(doc)) for (const c of textOf(block)) blocks.set(c, block.id);
  return blocks;
}

/**
 * Why `result` is not the undo (or redo) of the step from `before` to `after` in `now`, or null:
 * the step's text must go, the text it removed come back, in its old order and, in the blocks the
 * step changed, in its old block; the later edits stay. Lines keep their order.
 */
function wrongReplay(result: Doc, before: Doc, after: Doc, now: Doc, stepBlocks: ReadonlySet<string>): string | null {
  const [was, step, current, got] = [before, after, now, result].map((doc) => new Set(charsOf(doc)));
  const expected = [...current!].filter((c) => !step!.has(c) || was!.has(c));
  for (const c of was!) if (!step!.has(c)) expected.push(c);
  const sorted = (chars: Iterable<string>) => [...chars].sort().join("");
  if (sorted(got!) !== sorted(expected)) return `text ${sorted(got!)} instead of ${sorted(expected)}`;
  const kept = (doc: Doc) => [...charsOf(doc)].filter((c) => was!.has(c) && got!.has(c)).join("");
  if (kept(result) !== kept(before)) return `order ${kept(result)} instead of ${kept(before)}`;
  const [home, now2] = [blocksOf(before), blocksOf(result)];
  for (const [c, blockId] of home) if (stepBlocks.has(blockId) && now2.has(c) && now2.get(c) !== blockId) return `${c} in ${now2.get(c)} instead of ${blockId}`;
  // Nobody moves lines past each other here, so those from before the step are in their old order, empty ones too.
  const idsOf = (doc: Doc, other: Doc) => { const known = new Set([...textBlocks(other)].map(({ id }) => id)); return [...textBlocks(doc)].flatMap(({ id }) => (known.has(id) ? [id] : [])).join(" "); };
  if (idsOf(result, before) !== idsOf(before, result)) return `lines ${idsOf(result, before)} instead of ${idsOf(before, result)}`;
  return null;
}

/** Blocks the ops of a step name. */
function blocksNamed(ops: readonly Operation[]): Set<string> {
  const ids = new Set<string>();
  for (const op of ops) for (const key of ["blockId", "newBlockId", "intoBlockId"] as const) if (key in op) ids.add((op as unknown as Record<string, string>)[key]!);
  return ids;
}

describe("linear undo and redo (property)", () => {
  it("gives what mapping through everything gives, except where mapping misplaces restored text", () => {
    const seen = { compared: 0, mappedWrong: 0, mappedOnlyWrong: 0, selectionDiffers: 0 };
    let merges = 0;
    fc.assert(
      fc.property(fc.integer(), fc.integer({ min: 1, max: 30 }), (seed, steps) => {
        const r = randomFrom(seed);
        let unique = 0;
        const char = () => String.fromCodePoint(0x4e00 + unique++);
        let state = createState({ doc: parse("<p>0123</p><p>456</p><p>789</p>").doc });
        // The document each log length was reached with: a step [start, end) goes from docs[start] to docs[end].
        const docs = new Map<number, Doc>([[0, state.doc]]);
        const commit = (next: EditorState) => {
          docs.set(next.history.length, next.doc);
          state = next;
        };
        let time = 0;
        const both = (mode: "undo" | "redo"): void => {
          const stacks = historyOf(state.history, user);
          const step = (mode === "undo" ? stacks.undo : stacks.redo).at(-1);
          const mapped = replay(state, user, mode, { time }, "mapped");
          const fast = linear(state, mode, time);
          if (fast && step) {
            seen.compared++;
            // Mapping refuses to swap lines. Here a list had moved a line above an empty one it skipped,
            // and there is text in both by now. `replay` checks what the linear path gives the same way.
            const cause = mapped.ok ? undefined : (mapped.error.details as { cause?: { code: string } } | undefined)?.cause?.code;
            const isRefusedSwap = fast.ok && cause === "target_moved";
            if (!isRefusedSwap) expect(fast.ok ? "ok" : fast.error.code).toBe(mapped.ok ? "ok" : mapped.error.code);
            if (fast.ok && mapped.ok) {
              const [before, after] = [docs.get(step.start)!, docs.get(step.end)!];
              const stepBlocks = blocksNamed(logRange(state.history, step.start, step.end).map((link) => link.applied.op));
              const linearWrong = wrongReplay(fast.value.state.doc, before, after, state.doc, stepBlocks);
              const mappedWrong = wrongReplay(mapped.value.state.doc, before, after, state.doc, stepBlocks);
              if (mappedWrong) seen.mappedWrong++;
              // Both miss the check in one known way: undoing an added block takes text typed into it since.
              if (linearWrong || !mappedWrong) {
                expect(fast.value.state.doc).toEqual(mapped.value.state.doc);
                expect(fast.value.transaction.ops).toEqual(mapped.value.transaction.ops);
                if (JSON.stringify(fast.value.state.selection) !== JSON.stringify(mapped.value.state.selection)) seen.selectionDiffers++;
              } else seen.mappedOnlyWrong++;
            }
          }
          const auto = replay(state, user, mode, { time });
          if (auto.ok) commit(auto.value.state);
        };
        for (let i = 0; i < steps; i++) {
          time += r.pick([50, 100, 400, 2000]);
          const blocks = [...textBlocks(state.doc)];
          const block = r.pick(blocks);
          const offset = r.int(textOf(block).length);
          const caret = { blockId: block.id, offset };
          const roll = r.int(11);
          if (roll <= 2) {
            // The user pastes lines, types, deletes or splits: multi-op steps that undo must reverse.
            let anchor = caret;
            if (r.chance(0.3)) {
              const other = r.pick(blocks);
              anchor = { blockId: other.id, offset: r.int(textOf(other).length) };
            }
            state = must(applyTransaction(state, { ops: [], actor: user, selectionAfter: { kind: "text", anchor, head: caret } }));
            // Marks, block types and lists add steps whose inverses change marks and attrs, and add, remove or move blocks.
            const command = r.pick(["insertText", "insertText", "deleteBackward", "deleteForward", "splitBlock", "toggleMark", "setBlockType", "toggleList"] as const);
            const text = r.pick([[1], [2], [1, 1], [1, 1, 1], [2, 0, 1]]).map((n) => Array.from({ length: n }, char).join("")).join("\n");
            const args = command === "insertText" ? { text } : command === "toggleMark" ? { type: "bold" } : command === "setBlockType" ? { type: r.pick(["heading", "paragraph"]) } : command === "toggleList" ? { type: "bullet_list" } : undefined;
            const result = runCommand(state, command, args, user, { time });
            if (result.ok) commit(result.value.state);
          } else if (roll <= 6) {
            // The agent edits text: an insert, or a removal that collapses positions.
            const length = textOf(block).length - offset;
            const isInsert = r.chance(0.6) || length === 0;
            const ops: Operation[] = isInsert
              ? [{ type: "insert_inline", blockId: block.id, offset, inlines: [{ text: char() }] }]
              : [{ type: "remove_inline", blockId: block.id, offset, length: 1 + r.int(length - 1) }];
            const after = textOf(block).length + (isInsert ? 1 : -(ops[0] as { length: number }).length);
            if (after > 0 && r.chance(0.1)) ops.push({ type: "add_mark", blockId: block.id, from: 0, to: after, mark: { type: "bold" } });
            commit(must(applyTransaction(state, { ops, actor: agent }, { time })));
          } else if (roll === 7 && r.chance(0.3)) {
            // Now and then the agent splits a block, or at a block's start joins it to the one
            // before, as Backspace there does: left to mapping, and the merges give undo join
            // points to put text back at (#647, #666). Chosen without drawing, so recorded seeds replay.
            const previous = blocks[blocks.indexOf(block) - 1];
            const joined = offset === 0 && previous ? applyTransaction(state, { ops: [{ type: "merge_block", blockId: block.id, intoBlockId: previous.id }], actor: agent }, { time }) : null;
            if (joined?.ok) {
              merges++;
              commit(joined.value.state);
            } else commit(must(applyTransaction(state, { ops: [{ type: "split_block", blockId: block.id, offset, newBlockId: `s${i}` }], actor: agent }, { time })));
          } else if (roll === 8) {
            const undone = undo(state, agent, { time });
            if (undone.ok) commit(undone.value.state);
          } else {
            both(roll === 9 ? "undo" : "redo");
          }
        }
        for (let guard = 0; guard < 100 && historyOf(state.history, user).undo.length > 0; guard++) both("undo");
      }),
      {
        numRuns: propertyRuns(),
        // Counterexamples found by the property, kept as fixed cases: text put back at a merge's
        // join point, where undoing the merge splits (#594).
        examples: [
          // The step's own added block stays for what the agent typed in it, next to blocks that come back (#741).
          [-2147483648, 24],
          // A redo that moved a block to where it was, which undoing it must not send elsewhere (#741).
          [958381242, 9],
          [1026194278, 12],
          [483233787, 16],
          [814952453, 23],
          [1379245753, 25],
          [-2111769045, 20], // text put in one line of an inserted list, and as much taken out of another (#741)
          [714053767, 15], // an empty line between two that a deletion joined, typed in since: mapping puts it below both (#741)
          [-528795497, 26], // a redone Enter that put the rest of the line below someone else's: undoing it takes that back past theirs (#771)
          [295413579, 29], // an undone join that put the line back below one someone had split off: redoing it goes back past that (#771)
          [-150466312, 28], // the same in a list (#771)
          [-1522218157, 17], // a redone deletion that empties a line and then joins it: it goes, whatever is between (#771)
          [-1247061318, 30], // the same (#771)
          [-754973703, 15], // a list that moved a line above an empty one, typed in since (#741)
          [1277841658, 10], // a later insert where the split lands, after the step undid an earlier merge there (#610)
          [-603319262, 21], // typed before text that the step put back, next to where it took some out (#682)
          [1251397349, 14], // text put back where a later edit typed, after a merge's join point moved it (#647)
        ],
      },
    );
    console.log(`linear undo/redo: ${JSON.stringify({ ...seen, agentMerges: merges })}`);
    // The linear path ran often enough for the comparison to mean something.
    expect(seen.compared).toBeGreaterThan(propertyRuns() / 2);
  }, 60_000);
});
