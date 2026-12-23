// Counts the steps of settling every suggestion for an export (#541), in its own file because the counter has to
// load the code itself (test-support/step-count.ts).
import { describe, expect, test } from "vitest";
import type { Block, BlockSuggestion, Doc, Mark } from "../src/index.ts";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { withSuggestionsResolved } = await loadCounted(() => import("../src/index.ts"));

const author = { kind: "user", id: "ann" } as const;
const suggestion = (kind: BlockSuggestion["kind"], index: number, more: Partial<BlockSuggestion> = {}): BlockSuggestion => ({ kind, suggestion: `s${index}`, author, ...more });
const p = (id: string, more: Partial<Block> = {}): Block => ({ id, type: "paragraph", content: [{ text: id }], ...more });
const mark = (type: string, index: number): Mark => ({ type, attrs: { suggestion: `s${index}`, author } });
const each = (count: number, blocksOf: (index: number) => Block[]): Doc => ({ blocks: Array.from({ length: count }, (_, index) => blocksOf(index)).flat() });

const shapes: [string, (count: number) => Doc][] = [
  ["new blocks", (count) => each(count, (i) => [p(`a${i}`), p(`b${i}`, { suggestion: suggestion("insert", i) })])],
  ["new blocks one after the other", (count) => ({ blocks: [p("first"), ...each(count, (i) => [p(`b${i}`, { suggestion: suggestion("insert", i) })]).blocks] })],
  ["splits", (count) => each(count, (i) => [p(`a${i}`), p(`b${i}`, { suggestion: suggestion("split", i, { from: `a${i}` }) })])],
  ["one line split again and again", (count) => ({ blocks: [p("b-1"), ...each(count, (i) => [p(`b${i}`, { suggestion: suggestion("split", i, { from: `b${i - 1}` }) })]).blocks] })],
  ["joins", (count) => each(count, (i) => [p(`a${i}`), p(`b${i}`, { suggestion: suggestion("join", i) })])],
  ["removals", (count) => each(count, (i) => [p(`a${i}`), p(`b${i}`, { suggestion: suggestion("remove", i) })])],
  ["removals one after the other, then a join", (count) => ({ blocks: [p("first"), ...each(count, (i) => [p(`b${i}`, { suggestion: suggestion("remove", i) })]).blocks, p("last", { suggestion: suggestion("join", count) })] })],
  ["type changes", (count) => each(count, (i) => [p(`a${i}`, { type: "heading", attrs: { level: 2 }, suggestion: suggestion("set", i, { previous: { blockType: "paragraph" } }) })])],
  ["moves", (count) => each(count, (i) => [p(`f${i}`, { content: [], suggestion: suggestion("remove", i, { moved: `m${i}` }) }), p(`a${i}`), p(`m${i}`, { suggestion: suggestion("move", i, { from: `f${i}` }) })])],
  ["moves all to the end", (count) => ({ blocks: [...each(count, (i) => [p(`f${i}`, { content: [], suggestion: suggestion("remove", i, { moved: `m${i}` }) }), p(`a${i}`)]).blocks, ...each(count, (i) => [p(`m${i}`, { suggestion: suggestion("move", i, { from: `f${i}` }) })]).blocks] })],
  ["new quotes around moved blocks", (count) => each(count, (i) => [p(`f${i}`, { content: [], suggestion: suggestion("remove", i, { moved: `m${i}` }) }), { id: `q${i}`, type: "blockquote", suggestion: suggestion("insert", i), children: [p(`m${i}`, { suggestion: suggestion("move", i, { from: `f${i}` }) })] }])],
  ["one new list around moved blocks", (count) => ({ blocks: [p("first"), ...each(count, (i) => [p(`f${i}`, { content: [], suggestion: suggestion("remove", 0, { moved: `m${i}` }) })]).blocks, { id: "l", type: "bullet_list", suggestion: suggestion("insert", 0), children: Array.from({ length: count }, (_, i): Block => ({ id: `i${i}`, type: "list_item", suggestion: suggestion("insert", 0), children: [p(`m${i}`, { suggestion: suggestion("move", 0, { from: `f${i}` }) })] })) }] })],
  ["edits in one paragraph", (count) => ({ blocks: [{ id: "p", type: "paragraph", content: Array.from({ length: count }, (_, i) => [{ text: "a" }, { text: "b", marks: [mark("insertion", i)] }, { text: "c", marks: [mark("deletion", i)] }]).flat() }] })],
];

describe("settling every suggestion takes steps in line with the document, 250 then 2000 suggestions", () => {
  test.each(shapes)("%s", (_name, docOf) => {
    const small = docOf(250);
    const large = docOf(2000);
    for (const as of ["original", "accepted"] as const) {
      const growth = measureGrowth(() => withSuggestionsResolved(small, as), () => withSuggestionsResolved(large, as));
      expect(growth.ratio, `${as}: ${growth.text}`).toBeLessThan(LINEAR_LIMIT);
    }
  });
});
