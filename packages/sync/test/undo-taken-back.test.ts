// Someone else's undo arrives as plain edits. An undo here still tells that they took their own change back (#816, #847).
import { describe, expect, it } from "vitest";
import { createEditor, textBlocks } from "@molat/engine";
import type { Block, Editor } from "@molat/engine";
import { Pair } from "./support/editor-pair.ts";

const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const quote = (id: string, ...children: Block[]): Block => ({ id, type: "blockquote", children });
const textIn = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("");
const textsOf = (editor: Editor): string[] => [...textBlocks(editor.doc)].map(textIn);

type Spot = readonly [text: string, offset: number];
type Command = Parameters<Editor["run"]>;

function runAt(editor: Editor, from: Spot, to: Spot, ...command: Command): void {
  const at = ([text, offset]: Spot) => ({ blockId: [...textBlocks(editor.doc)].find((block) => textIn(block) === text)!.id, offset });
  editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: at(from), head: at(to) } });
  expect(editor.run(...command).ok).toBe(true);
}

function open(...texts: string[]) {
  const pair = new Pair(texts.map((text, i) => line(`line${i}`, text)));
  const [ann, ben] = pair.sides.map((side) => side.editor) as [Editor, Editor];
  return { pair, ann, ben };
}

describe("undoing after someone took their own change back", () => {
  const pasted: readonly (readonly [string, number, readonly Block[], Spot, Spot, Command])[] = [
    ["joined two pasted lines", 0, [line("x", "Buy milk"), line("y", "Call Ann")], ["Call AnnWrite the report", 0], ["Call AnnWrite the report", 0], ["deleteBackward"]],
    ["joined two lines pasted within a line", 6, [line("x", "Buy milk"), line("y", "Call Ann")], ["Call Annthe report", 0], ["Call Annthe report", 0], ["deleteBackward"]],
    ["removed the first pasted line", 0, [line("x", "Buy milk"), line("y", "Call Ann")], ["Buy milk", 0], ["Call AnnWrite the report", 0], ["deleteBackward"]],
    ["joined a pasted quote to the line after it", 0, [line("x", "Buy milk"), quote("q", line("y", "Call Ann"))], ["Call Ann", 0], ["Write the report", 0], ["deleteBackward"]],
    ["joined two lines pasted at the end", 16, [line("x", "Buy milk"), line("y", "Call Ann")], ["Call Ann", 0], ["Call Ann", 0], ["deleteBackward"]],
    ["pressed Enter in the first pasted line", 6, [line("x", "Buy milk"), line("y", "Call Ann")], ["Write Buy milk", 9], ["Write Buy milk", 9], ["splitBlock"]],
    ["typed over part of the first pasted line", 6, [line("x", "Buy milk"), line("y", "Call Ann")], ["Write Buy milk", 7], ["Write Buy milk", 11], ["insertText", { text: "Z" }]],
  ];
  it.each(pasted)("a paste goes whole when they %s (#816)", (_name, offset, blocks, from, to, command) => {
    const { pair, ann, ben } = open("Write the report");
    runAt(ann, ["Write the report", offset], ["Write the report", offset], "insertContent", { blocks: [...blocks] });
    pair.settle();
    runAt(ben, from, to, ...command);
    pair.settle();
    expect(ben.run("undo").ok).toBe(true);
    pair.settle();
    expect(ann.run("undo").ok).toBe(true);
    pair.settle();
    for (const editor of [ann, ben]) expect(textsOf(editor)).toEqual(["Write the report"]);
  });

  it.each([
    ["from the line before", ["Plans", "Call Ann today"], ["Plans", 3], ["Call Ben Smith today", 17]],
    ["within the line", ["Call Ann today"], ["Call Ben Smith today", 2], ["Call Ben Smith today", 17]],
  ] as [string, string[], Spot, Spot][])("the text typed over comes back in its place when they removed %s (#847)", (_name, texts, from, to) => {
    const { pair, ann, ben } = open(...texts);
    runAt(ann, ["Call Ann today", 5], ["Call Ann today", 8], "insertText", { text: "Ben Smith" });
    pair.settle();
    runAt(ben, from, to, "deleteBackward");
    pair.settle();
    ben.run("undo");
    pair.settle();
    expect(ann.run("undo").ok).toBe(true);
    pair.settle();
    for (const editor of [ann, ben]) expect(textsOf(editor)).toEqual(texts);
  });

  it("two joined lines part where they met when they removed the text around it (#847)", () => {
    const { pair, ann, ben } = open("Plans", "Call Ann");
    runAt(ann, ["Call Ann", 0], ["Call Ann", 0], "deleteBackward");
    pair.settle();
    runAt(ben, ["PlansCall Ann", 3], ["PlansCall Ann", 8], "deleteBackward");
    pair.settle();
    ben.run("undo");
    pair.settle();
    expect(ann.run("undo").ok).toBe(true);
    pair.settle();
    for (const editor of [ann, ben]) expect(textsOf(editor)).toEqual(["Plans", "Call Ann"]);
  });

  it("typed text goes after the words before it were undone (#838)", () => {
    const { pair, ann, ben } = open("Start here:");
    runAt(ann, ["Start here:", 11], ["Start here:", 11], "splitBlock");
    ann.run("insertText", { text: "ana words" });
    pair.settle();
    runAt(ben, ["ana words", 9], ["ana words", 9], "insertText", { text: " ben words" });
    pair.settle();
    for (const editor of [ann, ann, ben]) {
      expect(editor.run("undo").ok).toBe(true);
      pair.settle();
    }
    for (const editor of [ann, ben]) expect(textsOf(editor)).toEqual(["Start here:"]);
  });

  it.each(["image", "horizontal_rule"])("a paste leaves the text it went into when someone put an %s on a line of it that they emptied (#787)", (type) => {
    for (const inList of [false, true]) for (const offset of [0, 4]) for (const emptied of ["Buy milk", "Call Ann"]) {
      const start = line("line0", "the end");
      const pair = new Pair(inList ? [{ id: "list", type: "bullet_list", children: [{ id: "item", type: "list_item", children: [start] }] }] : [start]);
      const [ann, ben] = pair.sides.map((side) => side.editor) as [Editor, Editor];
      runAt(ann, ["the end", offset], ["the end", offset], "insertContent", { blocks: [line("x", "Buy milk"), line("y", "Call Ann")] });
      pair.settle();
      const whole = textsOf(ben).find((text) => text.includes(emptied))!;
      const at = whole.indexOf(emptied);
      runAt(ben, [whole, at], [whole, at + emptied.length], "deleteBackward");
      if (type === "image") ben.run("insertAtom", { type, attrs: { src: "https://example.com/a.png" } });
      else ben.run("insertAtom", { type });
      pair.settle();
      const before = textsOf(ben);
      // Without the line that the rest of the text came from, the undo is refused.
      const isUndone = ann.run("undo").ok;
      pair.settle();
      if (isUndone) expect(textsOf(ben).join("")).toBe("the end");
      else expect(textsOf(ben)).toEqual(before);
      expect(textsOf(ann)).toEqual(textsOf(ben));
    }
  });
});

it("undoes a paste of thousands of lines that became a code block (#801)", () => {
  const editor = createEditor({ doc: { blocks: [line("line0", "leftright")] }, actor: { kind: "user", id: "ann" } });
  const content = Array.from({ length: 4000 }, (_, i) => [{ text: `line ${i}` }, { type: "hard_break" }]).flat();
  runAt(editor, ["leftright", 4], ["leftright", 4], "insertContent", { blocks: [{ id: "x", type: "paragraph", content }] });
  expect(editor.run("setBlockType", { type: "code_block" }).ok).toBe(true);
  expect(editor.run("undo").ok).toBe(true);
  expect(editor.run("undo").ok).toBe(true);
  expect(textsOf(editor)).toEqual(["leftright"]);
});
