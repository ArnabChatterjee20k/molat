// Counts the work of undoing an "Accept all" after someone else pressed Enter in it (test-support/step-count.ts).
// Each change of the step was followed past every other one, also those in other paragraphs (#1038).
import { expect, it } from "vitest";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";
import type { Actor, Block, EditorState, Mark, Result } from "../src/index.ts";

const { applyTransaction, createState, findSuggestions, runCommand, undo } = await loadCounted(() => import("../src/index.ts"));

const ann: Actor = { kind: "user", id: "ann" };
const bob: Actor = { kind: "user", id: "bob" };

function must<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

/** Ten suggestions in each paragraph, all accepted by Ann. Then Bob pressed Enter in the middle one. */
function accepted(paragraphs: number): EditorState {
  const marks = (suggestion: string): Mark[] => [{ type: "deletion", attrs: { suggestion, author: { kind: "user", id: "bob" } } }];
  const blocks: Block[] = Array.from({ length: paragraphs }, (_, p) => ({
    id: `p${p}`,
    type: "paragraph",
    content: Array.from({ length: 10 }, (_, w) => [{ text: "keep " }, { text: "old ", marks: marks(`s${p}_${w}`) }]).flat(),
  }));
  const suggestions = blocks.flatMap((_, p) => Array.from({ length: 10 }, (_, w) => `s${p}_${w}`));
  const { state } = must(runCommand(createState({ doc: { blocks } }), "acceptSuggestions", { suggestions }, ann));
  return must(applyTransaction(state, { ops: [{ type: "split_block", blockId: `p${paragraphs / 2}`, offset: 5, newBlockId: "new" }], actor: bob })).state;
}

it("8x as many paragraphs take about 8x the work", () => {
  const [small, large] = [accepted(50), accepted(400)];
  let undone!: ReturnType<typeof undo>;
  const growth = measureGrowth(
    () => undo(small, ann),
    () => (undone = undo(large, ann)),
  );
  expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  expect(new Set(findSuggestions(must(undone).state.doc).map(({ id }) => id)).size).toBe(4000);
});
