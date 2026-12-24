// Undoing a suggested change to a list's levels while someone else splits an item in it: what is left of the
// suggestion never takes along what was there before (#1303). Two people, through real sync.
import { describe, expect, it } from "vitest";
import { contentText, findBlockSuggestions, textBlocks, validateDoc } from "@molat/engine";
import type { Block, Editor } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const item = (id: string, ...nested: Block[]): Block => ({ id: `${id}-item`, type: "list_item", children: [{ id, type: "paragraph", content: [{ text: id }] }, ...nested] });
const list = (id: string, ...children: Block[]): Block => ({ id, type: "bullet_list", children });
const lines = (editor: Editor): string[] => [...textBlocks(editor.doc)].map((block) => contentText(block.content!)).filter((text) => text !== "");

function run(editor: Editor, command: string, args?: Record<string, unknown>): void {
  const result = editor.run(command, args);
  if (!result.ok) throw new Error(`${command}: ${result.error.code}: ${result.error.message}`);
}

function at(editor: Editor, blockId: string, offset: number): void {
  editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: { blockId, offset }, head: { blockId, offset } } });
}

const call = item("call", list("about", item("car"), item("trip")));
const lists = {
  indent: [list("list", item("shopping"), call, item("post"))],
  outdent: [list("list", item("shopping", list("inner", item("milk"), call, item("bread"))), item("post"))],
};

describe.each(["indent", "outdent"] as const)("a suggested %s, undone while someone presses Enter in the item", (command) => {
  describe.each(["Ann's undo", "Ben's Enter"])("%s arrives first", (first) => {
    it.each(["rejectSuggestions", "acceptSuggestions"])("%s keeps the items nested in it", (settle) => {
      const pair = new Pair(lists[command]);
      const [ann, ben] = [pair.sides[0].editor, pair.sides[1].editor];
      const before = lines(ann).sort();
      run(ann, "setSuggesting", { on: true });
      at(ann, "call", 4);
      run(ann, command);
      pair.settle();

      at(ben, "call", 4);
      run(ben, "splitBlock");
      run(ann, "undo");
      // Ben's update was sent first.
      if (first === "Ann's undo") while (pair.isBusy) pair.deliver(Number.MAX_SAFE_INTEGER);
      else pair.settle();
      pair.expectEditorsMatch();
      expect(lines(ann).sort()).toEqual(before);

      const suggestions = [...new Set(findBlockSuggestions(ann.doc).map(({ suggestion }) => suggestion))];
      if (command === "indent") expect(suggestions).toHaveLength(1);
      if (suggestions.length > 0) run(ann, settle, { suggestions });
      pair.settle();
      pair.expectEditorsMatch();
      for (const editor of [ann, ben]) {
        expect(lines(editor).sort()).toEqual(before);
        expect(findBlockSuggestions(editor.doc)).toEqual([]);
        expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
      }
      expect(ben.doc).toEqual(ann.doc);
    });
  });
});

function rejectAll(pair: Pair): void {
  const [{ editor }] = pair.sides;
  run(editor, "rejectSuggestions", { suggestions: [...new Set(findBlockSuggestions(editor.doc).map(({ suggestion }) => suggestion))] });
  pair.settle();
  pair.expectEditorsMatch();
  expect(pair.sides[1].editor.doc).toEqual(editor.doc);
}

it("rejecting a pasted item keeps what someone else split off in it, once only the indent into it was undone", () => {
  const pair = new Pair(lists.indent);
  const [ann, ben] = [pair.sides[0].editor, pair.sides[1].editor];
  const before = lines(ann).sort();
  run(ann, "setSuggesting", { on: true });
  at(ann, "shopping", 8);
  run(ann, "insertContent", { blocks: [list("pasted", item("one"), item("two"))] });
  at(ann, "call", 4);
  run(ann, "indent");
  pair.settle();
  at(ben, "call", 4);
  run(ben, "splitBlock");
  run(ann, "undo");
  pair.settle();
  expect(lines(ann).sort()).toEqual([...before, "one", "two"].sort());
  rejectAll(pair);
  expect(lines(ann).sort()).toEqual(before);
});

it("rejecting a quote whose suggestion was undone keeps what someone else pasted in it", () => {
  const pair = new Pair(lists.indent);
  const [ann, ben] = [pair.sides[0].editor, pair.sides[1].editor];
  const before = lines(ann).sort();
  run(ann, "setSuggesting", { on: true });
  at(ann, "post", 4);
  run(ann, "toggleContainer", { type: "blockquote" });
  pair.settle();
  at(ben, "post", 4);
  run(ben, "insertContent", { blocks: [list("pasted", item("one"), item("two"))] });
  run(ann, "undo");
  pair.settle();
  rejectAll(pair);
  expect(lines(ann).sort()).toEqual([...before, "one", "two"].sort());
});

it("undo of an indent into a suggested item leaves nothing of that item behind when it is rejected", () => {
  const pair = new Pair(lists.indent);
  const { editor } = pair.sides[0];
  const before = editor.doc;
  run(editor, "setSuggesting", { on: true });
  at(editor, "shopping", 8);
  run(editor, "insertContent", { blocks: [list("pasted", item("one"), item("two"))] });
  at(editor, "call", 4);
  run(editor, "indent");
  const indented = editor.doc;
  run(editor, "undo");
  run(editor, "redo");
  expect(editor.doc).toEqual(indented);
  run(editor, "undo");
  pair.settle();
  rejectAll(pair);
  expect(editor.doc).toEqual(before);
});

it("undo and redo of a suggested indent still give the same documents as before", () => {
  const pair = new Pair(lists.indent);
  const { editor } = pair.sides[0];
  const before = editor.doc;
  run(editor, "setSuggesting", { on: true });
  at(editor, "call", 4);
  run(editor, "indent");
  const indented = editor.doc;
  for (let i = 0; i < 3; i++) {
    run(editor, "undo");
    expect(editor.doc).toEqual(before);
    run(editor, "redo");
    expect(editor.doc).toEqual(indented);
  }
  pair.settle();
  pair.expectEditorsMatch();
});
