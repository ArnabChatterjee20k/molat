import { expect, it } from "vitest";
import type { Block, Doc, Selection } from "@molat/engine";
import { commandTargets, isSameText, targetNow } from "../src/command-targets.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";

const text = (id: string, words: string, type = "paragraph"): Block => ({ id, type, content: words ? [{ text: words }] : [] });
const doc: Doc = {
  blocks: [
    text("title", "Title", "heading"),
    text("one", "First words here"),
    { id: "list", type: "bullet_list", children: [{ id: "item", type: "list_item", children: [text("two", "In a list")] }] },
    text("code", "let a = 1", "code_block"),
    text("three", "Last words here"),
    text("empty", ""),
  ],
};
const from = (blockId: string, offset: number, toBlock: string, toOffset: number): Selection => ({ kind: "text", anchor: { blockId, offset }, head: { blockId: toBlock, offset: toOffset } });
const words = (selection: Selection) => commandTargets(doc, selection).map(({ blockId, text }) => `${blockId}: ${text}`);

it("takes every selected paragraph with text, in reading order, whichever way it was selected", () => {
  const all = ["one: First words here", "two: In a list", "three: Last words here"];
  expect(words(from("title", 0, "empty", 0))).toEqual(all);
  expect(words(from("empty", 0, "title", 0))).toEqual(all);
  expect(words({ kind: "blocks", blockIds: ["title", "one", "list", "two", "three"] })).toEqual(all);
});

it("takes only the selected words of the first and the last one, and none of a block the selection only touches", () => {
  expect(words(from("one", 6, "three", 4))).toEqual(["one: words here", "two: In a list", "three: Last"]);
  expect(words(from("one", 0, "two", 0))).toEqual(["one: First words here"]);
  expect(words(from("one", 16, "two", 2))).toEqual(["two: In"]);
  expect(words(from("one", 11, "one", 6))).toEqual(["one: words"]);
});

it("takes a heading or code when it is all there is, and the block with the caret", () => {
  expect(words(from("title", 0, "title", 5))).toEqual(["title: Title"]);
  expect(words(from("code", 2, "code", 2))).toEqual(["code: let a = 1"]);
  expect(words(from("one", 3, "one", 3))).toEqual(["one: First words here"]);
  expect(words(from("empty", 0, "empty", 0))).toEqual([]);
  expect(words(from("gone", 0, "one", 3))).toEqual([]);
});

it("at its turn, a whole paragraph has what was typed in it, and selected words must still be where they were", () => {
  const [whole] = commandTargets(doc, from("one", 0, "one", 0));
  const [part] = commandTargets(doc, from("one", 6, "one", 11));
  const typed: Doc = { blocks: [text("one", "My first words here")] };
  expect(targetNow(typed, whole!)).toMatchObject({ from: 0, to: 19, text: "My first words here" });
  expect(targetNow(typed, part!)).toBeNull();
  expect(targetNow(doc, part!)).toEqual(part);
  expect(targetNow({ blocks: [] }, whole!)).toBeNull();
});

it("knows an answer that changes nothing, whatever its spaces", () => {
  expect(isSameText("  Already\nshort. ", "Already short.")).toBe(true);
  expect(isSameText("See and sum", "See \uFFFC and sum")).toBe(true);
  expect(isSameText("Short.", "Already short.")).toBe(false);
});

it("stays fast on a long document", () => {
  const long: Doc = { blocks: Array.from({ length: 20_000 }, (_, index) => text(`b${index}`, "Some words in a paragraph")) };
  expect(timeFastest(() => commandTargets(long, from("b0", 0, "b19999", 5))).ms).toBeLessThan(timeBudgetMs());
});
