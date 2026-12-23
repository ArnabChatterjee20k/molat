// One person takes back Enter at the start of a list item while the other indents that item: nobody's text goes (#850).
import { describe, expect, it } from "vitest";
import { contentText, findBlockSuggestions, textBlocks } from "@molat/engine";
import type { Block, Doc, Editor } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const item = (id: string, isTicked: boolean, ...inside: Block[]): Block => ({ id, type: "task_item", ...(isTicked ? { attrs: { checked: true } } : {}), children: [{ id: `${id}-text`, type: "paragraph", content: [{ text: id }] }, ...inside] });
const lines = (doc: Doc) => [...textBlocks(doc)].map((block) => contentText(block.content!));

function run(editor: Editor, command: string, args?: Record<string, unknown>): void {
  const result = editor.run(command, args);
  if (!result.ok) throw new Error(`${command}: ${result.error.message}`);
}

function putCaret(editor: Editor, text: string): void {
  const blockId = [...textBlocks(editor.doc)].find((block) => contentText(block.content!) === text)!.id;
  const at = { blockId, offset: 0 };
  editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: at, head: at } });
}

const takeBack: [string, boolean, (editor: Editor) => void][] = [
  ["undo", false, (editor) => run(editor, "undo")],
  ["undo, suggesting", true, (editor) => run(editor, "undo")],
  ["Backspace", false, (editor) => run(editor, "deleteBackward")],
  ["Backspace, suggesting", true, (editor) => run(editor, "deleteBackward")],
  ["rejecting it", true, (editor) => run(editor, "rejectSuggestions", { suggestions: [...new Set(findBlockSuggestions(editor.doc).map(({ suggestion }) => suggestion))] })],
];

describe.each([true, false])("Enter at the start of an item (ticked: %s) is taken back while someone indents it", (isTicked) => {
  // An unticked one isn't taken back with one Backspace.
  for (const [name, isSuggesting, takesBack] of takeBack.filter(([way]) => isTicked || !way.startsWith("Backspace"))) {
    for (const isTabFirst of [true, false]) {
      it(`by ${name}, ${isTabFirst ? "the indent" : "that"} first`, () => {
        const pair = new Pair([{ id: "list", type: "task_list", children: [item("12", false), item("AB", isTicked, { id: "sub", type: "task_list", children: [item("EF", false)] }), item("78", false)] }]);
        const [ann, ben] = [pair.sides[0].editor, pair.sides[1].editor];
        run(ann, "setSuggesting", { on: isSuggesting });
        putCaret(ann, "AB");
        run(ann, "splitBlock");
        pair.settle();
        putCaret(ben, "AB");
        const acts = [() => run(ben, "indent"), () => takesBack(ann)];
        for (const act of isTabFirst ? acts : acts.reverse()) act();
        pair.settle();
        pair.expectEditorsMatch();
        expect(ann.doc).toEqual(ben.doc);
        for (const text of ["12", "AB", "EF", "78"]) expect(lines(ann.doc)).toContain(text);
      });
    }
  }
});
