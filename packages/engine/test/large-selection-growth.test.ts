// Counts the steps of deleting many selected blocks, in its own file because the counter has to load
// the engine itself (test-support/step-count.ts). Every selected id was looked up again for every
// operation, so 2,000 blocks took seconds (#714).
import { describe, expect, it } from "vitest";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";
import type { Actor, Block, EditorState, Result } from "../src/index.ts";

const { applyTransaction, createState, redo, runCommand, undo } = await loadCounted(() => import("../src/index.ts"));
const { createSuggestionMode } = await loadCounted(() => import("../src/suggest.ts"));

const user: Actor = { kind: "user", id: "u1" };
const paragraph = (id: string): Block => ({ id, type: "paragraph", content: [{ text: "text" }] });
const quote = (id: string): Block => ({ id, type: "blockquote", children: [paragraph(`${id}-text`)] });

function must(result: Result<{ readonly state: EditorState }>): EditorState {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value.state;
}

/** `count` blocks, all of them selected as blocks. */
function selected(count: number, blockOf: (id: string) => Block): EditorState {
  const blocks = Array.from({ length: count }, (_, i) => blockOf(`b${i}`));
  return createState({ doc: { blocks }, selection: { kind: "blocks", blockIds: blocks.map((block) => block.id) } });
}

describe("deleting many selected blocks", () => {
  for (const [name, blockOf] of [["paragraphs", paragraph], ["quotes", quote]] as const) {
    for (const isSuggesting of [false, true]) {
      it(`takes steps that grow linearly with the ${name}${isSuggesting ? ", as a suggestion" : ""}, and so do undo and redo`, () => {
        const deleteAll = (state: EditorState) => must(runCommand(state, "deleteSelection", undefined, user, isSuggesting ? { suggesting: createSuggestionMode(user, null) } : {}));
        const small = selected(200, blockOf);
        const large = selected(1_600, blockOf);
        const deletion = measureGrowth(() => deleteAll(small), () => deleteAll(large));
        expect(deletion.ratio, deletion.text).toBeLessThan(LINEAR_LIMIT);
        const [smallDeleted, largeDeleted] = [deleteAll(small), deleteAll(large)];
        const undoing = measureGrowth(() => must(undo(smallDeleted, user)), () => must(undo(largeDeleted, user)));
        expect(undoing.ratio, undoing.text).toBeLessThan(LINEAR_LIMIT);
        const [smallUndone, largeUndone] = [must(undo(smallDeleted, user)), must(undo(largeDeleted, user))];
        expect(largeUndone.doc).toEqual(large.doc);
        const redoing = measureGrowth(() => must(redo(smallUndone, user)), () => must(redo(largeUndone, user)));
        expect(redoing.ratio, redoing.text).toBeLessThan(LINEAR_LIMIT);
      });
    }
  }

  it("maps the selection in steps that grow linearly when half of the selected blocks merge into the others", () => {
    const mergePairs = (state: EditorState) => must(applyTransaction(state, { ops: Array.from({ length: state.doc.blocks.length / 2 }, (_, i) => ({ type: "merge_block", blockId: `b${2 * i + 1}`, intoBlockId: `b${2 * i}` })), actor: user }));
    const small = selected(200, paragraph);
    const large = selected(1_600, paragraph);
    expect(mergePairs(large).selection).toEqual({ kind: "blocks", blockIds: Array.from({ length: 800 }, (_, i) => `b${2 * i}`) });
    const growth = measureGrowth(() => mergePairs(small), () => mergePairs(large));
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  });
});

describe("suggesting the removal of a range over the actor's own suggested splits", () => {
  /** A block, then `count` blocks each split off the one before, with a selection from the first to the last. */
  function overSplits(count: number, unrelated = 0): EditorState {
    const split = (i: number): Block => ({ ...paragraph(`b${i}`), suggestion: { kind: "split", suggestion: "s1", author: user, from: `b${i - 1}` } });
    const blocks = [paragraph("b0"), ...Array.from({ length: count }, (_, i) => split(i + 1)), ...Array.from({ length: unrelated }, (_, i) => paragraph(`after${i}`))];
    return createState({ doc: { blocks }, selection: { kind: "text", anchor: { blockId: "b0", offset: 0 }, head: { blockId: `b${count}`, offset: 4 } } });
  }
  const remove = (state: EditorState) => runCommand(state, "deleteSelection", undefined, user, { suggesting: createSuggestionMode(user, null) });

  it("takes steps that grow linearly with the splits (#823)", () => {
    const small = overSplits(125);
    const large = overSplits(1_000);
    expect(must(remove(large)).doc.blocks.map((block) => block.id)).toEqual(["b0"]);
    const growth = measureGrowth(() => must(remove(small)), () => must(remove(large)));
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  });

  it("takes about as many steps in a long document as in a short one", () => {
    const short = overSplits(500);
    const long = overSplits(500, 8_000);
    const growth = measureGrowth(() => must(remove(short)), () => must(remove(long)), 2);
    expect(growth.ratio, growth.text).toBeLessThan(2);
  });

  it("is refused without more work for each split past the most one removal can take back", () => {
    const small = overSplits(1_500);
    const large = overSplits(12_000);
    for (const state of [small, large]) expect(remove(state)).toMatchObject({ ok: false, error: { code: "suggestion_unsupported" } });
    const growth = measureGrowth(() => remove(small), () => remove(large));
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  });
});
