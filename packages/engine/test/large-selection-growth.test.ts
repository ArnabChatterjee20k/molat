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
