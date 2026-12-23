// Counts the steps of a merge, in its own file because the counter has to load the merge itself
// (test-support/step-count.ts).
import type { Block, Doc } from "@molat/engine";
import { expect, test } from "vitest";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { mergeByBlock } = await loadCounted(() => import("../src/merge-blocks.ts"));

const para = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });

/** A list of `count` items as base, ours (every even item changed) and theirs (every odd item changed). */
const sides = (count: number): [Doc, Doc, Doc] => {
  const list = (changed: (index: number) => boolean, text: string): Doc => ({
    blocks: [{ id: "l", type: "bullet_list", children: Array.from({ length: count }, (_, index) => ({ id: `i${index}`, type: "list_item", children: [para(`p${index}`, changed(index) ? text : "same")] })) }],
  });
  return [list(() => false, ""), list((index) => index % 2 === 0, "ours"), list((index) => index % 2 === 1, "theirs")];
};

test("a long list with a different item changed on each side merges in steps that grow linearly", () => {
  const small = sides(2_500);
  const large = sides(20_000);
  expect(mergeByBlock(...large)?.conflicts).toEqual([]);
  const growth = measureGrowth(() => mergeByBlock(...small), () => mergeByBlock(...large));
  expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
});

/** The same list with a new item after every tenth one, on each side. */
const bothAdded = (count: number): [Doc, Doc, Doc] => {
  const list = (side: string): Doc => ({
    blocks: [{ id: "l", type: "bullet_list", children: Array.from({ length: count }, (_, index) => [`i${index}`, ...(side !== "" && index % 10 === 0 ? [`${side}${index}`] : [])]).flat().map((id) => ({ id, type: "list_item", children: [para(`p${id}`, id)] })) }],
  });
  return [list(""), list("o"), list("t")];
};

test("a long list both sides added items to merges in steps that grow linearly", () => {
  const small = bothAdded(2_500);
  const large = bothAdded(20_000);
  const merged = mergeByBlock(...large)!;
  expect([merged.conflicts.length, merged.doc.blocks[0]!.children!.length]).toEqual([0, 24_000]);
  const growth = measureGrowth(() => mergeByBlock(...small), () => mergeByBlock(...large));
  expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
});

/** A document of `count` paragraphs as base, ours and theirs: each side changes, adds and deletes different ones. */
const smallBlocks = (count: number): [Doc, Doc, Doc] => {
  const side = (which: number, text: string): Doc => ({
    blocks: Array.from({ length: count }, (_, index) => index).flatMap((index) => {
      if (index % 8 === which + 4) return [];
      const own = para(`b${index}`, index % 8 === which ? text : "same");
      return index % 8 === which + 2 ? [own, para(`${text}${index}`, "new")] : [own];
    }),
  });
  return [side(-8, "base"), side(0, "ours"), side(1, "theirs")];
};

test("a document of many small blocks, changed, added to and deleted from on each side, merges in steps that grow linearly", () => {
  const small = smallBlocks(1_000);
  const large = smallBlocks(8_000);
  const merged = mergeByBlock(...large)!;
  expect(merged.conflicts).toEqual([]);
  // Each side deletes an eighth of the blocks and adds as many.
  expect(merged.doc.blocks).toHaveLength(8_000);
  const growth = measureGrowth(() => mergeByBlock(...small), () => mergeByBlock(...large));
  expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
});
