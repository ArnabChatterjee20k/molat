// Enter in text that is suggested to join a line elsewhere, while someone else types in that text (#1091). Two people, through real sync.
import { expect, it } from "vitest";
import { findBlockSuggestions, findSuggestions, textBlocks, contentText } from "@molat/engine";
import type { Block, Editor } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const list = (...lines: Block[]): Block => ({ id: "l", type: "bullet_list", children: lines.map((child) => ({ id: `item-${child.id}`, type: "list_item", children: [child] })) });
const linesOf = (editor: Editor) => [...textBlocks(editor.doc)].map(({ content }) => contentText(content!));

function run(editor: Editor, command: string, args?: Record<string, unknown>, at?: { blockId: string; offset: number }): void {
  if (at) expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: at, head: at } }).ok).toBe(true);
  expect(editor.run(command, args), command).toMatchObject({ ok: true });
}

it.each<[string, Block[]]>([
  ["a paragraph and a list", [line("a", "ab"), list(line("b", "cd"))]],
  ["two list items", [list(line("a", "ab"), line("b", "cd"))]],
])("keeps what someone types in the joined text at the same moment: %s", (_, blocks) => {
  for (const [verdict, lines] of [["acceptSuggestions", ["abc", "dZ"]], ["rejectSuggestions", ["ab", "cdZ"]]] as const) {
    const pair = new Pair(blocks);
    const [ann, ben] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
    run(ann, "setSuggesting", { on: true });
    run(ann, "deleteForward", undefined, { blockId: "a", offset: 2 });
    pair.settle();
    run(ann, "splitBlock", undefined, { blockId: "b", offset: 1 });
    run(ben, "insertText", { text: "Z" }, { blockId: "b", offset: 2 });
    pair.settle();
    const suggestions = [...new Set([...findSuggestions(ben.doc).map(({ id }) => id), ...findBlockSuggestions(ben.doc).map(({ suggestion }) => suggestion)])];
    run(ben, verdict, { suggestions });
    pair.settle();
    pair.expectEditorsMatch();
    expect(linesOf(ann)).toEqual(lines);
  }
});

it("keeps what someone types in the joined text while Backspace takes the new item out of the list", () => {
  for (const [verdict, lines] of [["acceptSuggestions", ["abZ", "cd"]], ["rejectSuggestions", ["ab", "cdZ"]]] as const) {
    const pair = new Pair([list(line("a", "ab"), line("b", "cd"))]);
    const [ann, ben] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
    run(ann, "setSuggesting", { on: true });
    run(ann, "deleteForward", undefined, { blockId: "a", offset: 2 });
    run(ann, "splitBlock");
    pair.settle();
    run(ann, "deleteBackward");
    run(ben, "insertText", { text: "Z" }, { blockId: "b", offset: 2 });
    pair.settle();
    const suggestions = [...new Set([...findSuggestions(ben.doc).map(({ id }) => id), ...findBlockSuggestions(ben.doc).map(({ suggestion }) => suggestion)])];
    run(ben, verdict, { suggestions });
    pair.settle();
    pair.expectEditorsMatch();
    expect(linesOf(ann)).toEqual(lines);
  }
});
