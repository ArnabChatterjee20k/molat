// Finding what an accept keeps of suggested drags, and putting it back (#1317). How two people get there is tested in packages/sync.
import { expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { acceptedCopies, createEditor, textBlocks, type Block, type Doc, type Inline, type Operation } from "../src/index.ts";

const author = { kind: "user", id: "ann" };
const marked = (text: string, type: string, suggestion: string): Inline => ({ text, marks: [{ type, attrs: { suggestion, author } }] });
const textOf = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("");

/** The document before suggestions are accepted, and the operations of accepting them all. */
const accept = (blocks: readonly Block[]): { before: Doc; ops: readonly Operation[] } => {
  const editor = createEditor({ doc: { blocks: [...blocks] }, actor: { kind: "user", id: "ben" } });
  const before = editor.doc;
  let ops: readonly Operation[] = [];
  editor.subscribe(({ transaction }) => void (ops = transaction.ops));
  const suggestions = new Set(blocks.flatMap(({ content }) => (content ?? []).flatMap(({ marks }) => (marks ?? []).map(({ attrs }) => String(attrs!.suggestion)))));
  expect(editor.run("acceptSuggestions", { suggestions: [...suggestions] }).ok).toBe(true);
  return { before, ops };
};

it("finds the text of a drag where it is after the accept, and leaves other suggestions", () => {
  const { before, ops } = accept([
    { id: "a", type: "paragraph", content: [marked("gone", "deletion", "d1"), { text: "Buy " }, marked("milk ", "deletion", "d2")] },
    { id: "b", type: "paragraph", content: [marked("new", "insertion", "i1"), { text: "Call " }, marked("milk ", "insertion", "i2"), { text: "Sam" }] },
  ]);
  expect(acceptedCopies(before, ops)).toEqual([{ struck: [{ type: "deletion", attrs: { suggestion: "d2", author } }], from: { blockId: "b", offset: 8 }, to: { blockId: "b", offset: 13 } }]);
});

it("puts a drag back where it was, and takes it out again only while it reads the same", () => {
  const editor = createEditor({ doc: { blocks: [{ id: "a", type: "paragraph", content: [{ text: "Call milk Sam" }] }] }, actor: { kind: "user", id: "ben" } });
  const before = editor.doc;
  const place = { blockId: "a", offset: 5 };
  const was = { doc: before, from: place, to: { blockId: "a", offset: 10 } };
  const line = (): string => textOf([...textBlocks(editor.doc)][0]!);
  expect(editor.putDragBack("d1", { from: place, to: was.to }, was).ok).toBe(true);
  expect(line(), "nothing was missing").toBe("Call milk Sam");
  editor.applyRemote({ ops: [{ type: "remove_inline", blockId: "a", offset: 5, length: 5 }], actor: { kind: "user", id: "ann" } });
  editor.putDragBack("d1", { from: place, to: place }, was);
  expect(line()).toBe("Call milk Sam");
  expect(editor.can("undo"), "it is in nobody's undo").toBe(false);
  editor.applyRemote({ ops: [{ type: "insert_inline", blockId: "a", offset: 7, inlines: [{ text: "X" }] }], actor: { kind: "user", id: "ann" } });
  expect(editor.takeDragOut("d1", false).ok).toBe(false);
  expect(line()).toBe("Call miXlk Sam");
  editor.applyRemote({ ops: [{ type: "remove_inline", blockId: "a", offset: 7, length: 1 }], actor: { kind: "user", id: "ann" } });
  expect(editor.takeDragOut("d1", false).ok).toBe(true);
  expect(line()).toBe("Call Sam");
  expect(editor.takeDragOut("d2", false).ok).toBe(false);
});

it("stays fast for thousands of suggestions whose texts start alike", () => {
  const blocks = Array.from({ length: 600 }, (_, i): Block => ({ id: `b${i}`, type: "paragraph", content: [marked("a".repeat(i + 1), "deletion", `d${i}`), { text: " " }, marked("a".repeat(i + 1) + "b", "insertion", `i${i}`)] }));
  const { before, ops } = accept(blocks);
  const { ms, value } = timeFastest(() => acceptedCopies(before, ops));
  expect(value).toEqual([]);
  expect(ms).toBeLessThan(timeBudgetMs());
});
