// Counts the work of splitting and removing many blocks of one shared text (test-support/step-count.ts),
// Yjs's included. Each split sorted the whole text again, listed all its segments again and made Yjs walk
// it from its start, so all three grew with the square of the number of blocks (#195).
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import type { Operation } from "@molat/engine";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";
import type { YDocBinding } from "../src/index.ts";

const { bindYDoc, readDoc } = await loadCounted(() => import("../src/index.ts"), ["yjs"]);

/** A document whose one block has a character for each of `count` splits. */
function longBlock(count: number): { readonly ydoc: Y.Doc; readonly binding: YDocBinding } {
  const ydoc = new Y.Doc();
  const binding = bindYDoc(ydoc, { onRemoteTransaction: () => {} });
  binding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "b0", type: "paragraph", content: [{ text: "x".repeat(count + 2) }] } }]);
  return { ydoc, binding };
}

/** Splits one character off the front of the text `count` times, one transaction each. */
function split(binding: YDocBinding, count: number): void {
  for (let i = 0; i < count; i++) binding.applyOperations([{ type: "split_block", blockId: `b${i}`, offset: 1, newBlockId: `b${i + 1}` }]);
}

const removals = (count: number): Operation[] => Array.from({ length: count }, (_, i) => ({ type: "remove_block", blockId: `b${i + 1}` }));
const idsIn = (ydoc: Y.Doc): string[] => readDoc(ydoc).blocks.map(({ id }) => id);

describe("8x as many blocks of one shared text take about 8x the work", () => {
  const [few, many] = [500, 4000];

  it("to split off, one transaction each", () => {
    const [small, large] = [longBlock(few), longBlock(many)];
    const growth = measureGrowth(
      () => split(small.binding, few),
      () => split(large.binding, many),
    );
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
    expect(idsIn(large.ydoc)).toEqual(Array.from({ length: many + 1 }, (_, i) => `b${i}`));
  });

  it("to remove, in one transaction", () => {
    const [small, large] = [longBlock(few), longBlock(many)];
    split(small.binding, few);
    split(large.binding, many);
    const growth = measureGrowth(
      () => small.binding.applyOperations(removals(few)),
      () => large.binding.applyOperations(removals(many)),
    );
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
    expect(idsIn(large.ydoc)).toEqual(["b0"]);
  });
});
