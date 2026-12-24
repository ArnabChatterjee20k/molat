// Undo of a replace-all over many lines after someone else removed some of them (#1336).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, contentText, createState, invertOperation, redo, runCommand, undo } from "../src/index.ts";
import type { Actor, Block, EditorState, Operation, Result } from "../src/index.ts";
import { logRange } from "../src/history.ts";
import { followTogether, Rebase, withReplayLimits } from "../src/rebase.ts";

const ann: Actor = { kind: "user", id: "ann" };
const ben: Actor = { kind: "user", id: "ben" };

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

const linesOf = (count: number, text: string): Block[] => Array.from({ length: count }, (_, i) => ({ id: `p${i}`, type: "paragraph", content: [{ text }] }));

/** Ann replaced "foo" in every line, and Ben then removed every fifth of the first lines, one at a time. */
function replacedThenRemoved(count: number, removals: number): EditorState {
  const blocks = linesOf(count, "a foo b");
  let state = must(runCommand(createState({ doc: { blocks } }), "replaceText", { ranges: blocks.map(({ id }) => ({ blockId: id, from: 2, to: 5 })), text: "bar" }, ann)).state;
  for (let i = 0; i < removals; i++) state = must(applyTransaction(state, { ops: [{ type: "remove_block", blockId: `p${i * 5}` }], actor: ben })).state;
  return state;
}

describe("undo of a large replace-all after someone else removed lines (#1336)", () => {
  // Undo is refused past a fixed number of steps, so that it works at all shows that it doesn't take lines times removals.
  it("8,000 lines, 300 removed since: every line that is left has its text back, and redo replaces it again", () => {
    const state = replacedThenRemoved(8_000, 300);
    const undone = must(undo(state, ann)).state;
    const texts = (doc: EditorState["doc"]) => new Set(doc.blocks.map(({ content }) => contentText(content!)));
    expect(undone.doc.blocks.map(({ id }) => id)).toEqual(state.doc.blocks.map(({ id }) => id));
    expect(texts(undone.doc)).toEqual(new Set(["a foo b"]));
    expect(texts(must(redo(undone, ann)).state.doc)).toEqual(new Set(["a bar b"]));
  });

  it("a change moves only what it has to do with: the steps grow with the removals, not with the lines", () => {
    const state = replacedThenRemoved(1_000, 200);
    const { base } = state.history.log;
    const removals = logRange(state.history, base + 2_000);
    expect(removals).toHaveLength(200);
    const inverses = logRange(state.history, base, base + 2_000).map((link) => new Rebase(must(invertOperation(link.applied.op)), link));
    // Three for each removal: the start and the end of the new text, and the place of the old one.
    expect(withReplayLimits(new Set(), 3 * 200, () => (followTogether(inverses, [], removals), true))).toBe(true);
    expect(inverses.filter((inverse) => inverse.result().length === 0)).toHaveLength(400);
  });

  it("operations that follow a chain together end where each does alone (property)", () => {
    let moved = 0;
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.nat(10), fc.nat(30), fc.nat(30), fc.nat(11)), { minLength: 20, maxLength: 60, size: "max" }), (changes) => {
        const quote: Block = { id: "q", type: "blockquote", children: linesOf(3, "some text").map((line) => ({ ...line, id: `q${line.id}` })) };
        let state: EditorState = createState({ doc: { blocks: [...linesOf(5, "some text"), quote] } });
        for (const [n, [kind, a, b, c]] of changes.entries()) {
          const parent = a % 3 === 0 ? state.doc.blocks.find(({ id }) => id === "q") : undefined;
          const lines = (parent?.children ?? state.doc.blocks).filter(({ content }) => content);
          const index = lines.length > 0 ? a % lines.length : -1;
          const { id: blockId = "", content = [] } = lines[index] ?? {};
          const { length } = contentText(content);
          const from = b % (length + 1);
          const op: Operation | null =
            kind === 9 && c < 3 ? { type: "remove_block", blockId: "q" }
            : index < 0 ? null
            : kind < 3 ? { type: "insert_inline", blockId, offset: from, inlines: [{ text: "xyz".slice(c % 3) }] }
            : kind < 5 ? (from < length ? { type: "remove_inline", blockId, offset: from, length: Math.min(length - from, 1 + (c % 5)) } : null)
            : kind === 5 ? { type: "split_block", blockId, offset: from, newBlockId: `n${n}` }
            : kind === 6 ? (index > 0 ? { type: "merge_block", blockId, intoBlockId: lines[index - 1]!.id } : null)
            : kind === 7 ? { type: "move_block", blockId, parentId: c % 2 && state.doc.blocks.some(({ id }) => id === "q") ? "q" : null, index: 0 }
            : kind === 8 && lines.length > 1 ? { type: "remove_block", blockId }
            : null;
          const actor = c % 2 ? ann : ben;
          const next = op ? applyTransaction(state, { ops: [op], actor }, { time: n * 10_000 }) : c % 3 ? undo(state, actor) : redo(state, actor);
          if (next.ok) state = next.value.state;
        }
        const links = logRange(state.history, state.history.log.base);
        const half = links.length >> 1;
        const inverses = () => links.slice(0, half).map((link, k) => new Rebase(must(invertOperation(link.applied.op)), link).through(links.slice(k + 1, half)));
        const together = inverses();
        const before = together.map((rebase) => JSON.stringify(rebase.result()));
        followTogether(together, [], links.slice(half));
        const alone = inverses().map((rebase) => rebase.through(links.slice(half)).result());
        expect(together.map((rebase) => rebase.result())).toEqual(alone);
        moved += alone.filter((ops, i) => JSON.stringify(ops) !== before[i]).length;
      }),
      { numRuns: propertyRuns(), endOnFailure: true },
    );
    expect(moved).toBeGreaterThan(100);
  });
});
