import { textBlocks } from "@molat/engine";
import type { Block, Editor } from "@molat/engine";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Pair } from "./support/editor-pair.ts";

const line = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const textIn = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("");
const linesOf = (editor: Editor): Block[] => [...textBlocks(editor.doc)];
const textsOf = (editor: Editor): string[] => linesOf(editor).map(textIn);

function select(editor: Editor, from: string, offset: number, to = from, end = offset): void {
  editor.apply({ ops: [], actor: editor.actor, addToHistory: false, selectionAfter: { kind: "text", anchor: { blockId: from, offset }, head: { blockId: to, offset: end } } });
}

const idOf = (editor: Editor, text: string): string => linesOf(editor).find((block) => textIn(block) === text)!.id;

function open(...texts: string[]) {
  const pair = new Pair(texts.map((text, i) => line(`line${i}`, text)));
  const [ann, ben] = pair.sides.map((side) => side.editor) as [Editor, Editor];
  const benDoes = (...steps: ("undo" | "redo")[]) => steps.map((step) => {
    const isDone = ben.run(step).ok;
    pair.settle();
    return isDone;
  });
  return { pair, ann, ben, benDoes };
}

describe("lines keep their order when a removed one comes back (#941)", () => {
  it("next to a list someone made of the line after it", () => {
    const { pair, ann, ben, benDoes } = open("First", "Second", "Third");
    ben.apply({ ops: [{ type: "remove_block", blockId: "line1" }], actor: ben.actor });
    pair.settle();
    select(ann, "line2", 0);
    ann.run("toggleList", { type: "task_list" });
    pair.settle();
    expect(benDoes("undo")).toEqual([true]);
    expect(textsOf(ann)).toEqual(["First", "Second", "Third"]);
    expect(ben.doc.blocks.map((block) => block.type)).toEqual(["paragraph", "paragraph", "task_list"]);
  });

  it("next to a quote someone made of the line before it", () => {
    const { pair, ann, ben, benDoes } = open("First", "Second", "Third");
    ben.apply({ ops: [{ type: "remove_block", blockId: "line1" }], actor: ben.actor });
    pair.settle();
    select(ann, "line0", 0);
    ann.run("toggleContainer", { type: "blockquote" });
    pair.settle();
    expect(benDoes("undo")).toEqual([true]);
    expect(textsOf(ann)).toEqual(["First", "Second", "Third"]);
    expect(ben.doc.blocks.map((block) => block.type)).toEqual(["blockquote", "paragraph", "paragraph"]);
  });

  it("after a join was undone and redone around someone else's change", () => {
    const { pair, ann, ben, benDoes } = open("First", "Second", "Third");
    ben.apply({ ops: [{ type: "remove_block", blockId: "line1" }], actor: ben.actor });
    select(ben, "line0", 5, "line2", 0);
    ben.run("deleteBackward");
    ben.run("toggleList", { type: "bullet_list" });
    pair.settle();
    select(ann, idOf(ann, "FirstThird"), 0);
    ann.run("toggleList", { type: "task_list" });
    pair.settle();
    expect(benDoes("undo", "undo", "redo", "redo", "undo", "undo", "undo")).toEqual(Array(7).fill(true));
    expect(textsOf(ann)).toEqual(["First", "Second", "Third"]);
  });

  it("whatever they did, while someone else only changes types", { timeout: 60_000 }, () => {
    const step = fc.record({ kind: fc.constantFrom("remove", "join", "over", "type", "enter", "backspace", "list", "container"), at: fc.nat(9), offset: fc.nat(9) });
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 5 }), fc.nat(5), fc.record({ kind: fc.constantFrom("list", "list", "heading"), at: fc.nat(9) }), fc.array(fc.constantFrom("undo" as const, "undo" as const, "redo" as const), { maxLength: 8 }), (steps, turn, change, walk) => {
        const { pair, ann, ben, benDoes } = open("First", "Second", "Third");
        const someoneChanges = () => {
          const lines = linesOf(ann);
          select(ann, lines[change.at % lines.length]!.id, 0);
          if (change.kind === "list") ann.run("toggleList", { type: "task_list" });
          else ann.run("setHeading", { level: 2 });
          pair.settle();
        };
        for (const [i, { kind, at, offset }] of steps.entries()) {
          if (i === turn) someoneChanges();
          const lines = linesOf(ben);
          const block = lines[at % lines.length]!;
          const length = textIn(block).length;
          const next = lines[(at % lines.length) + 1];
          if (kind === "remove" && lines.length > 1) ben.apply({ ops: [{ type: "remove_block", blockId: block.id }], actor: ben.actor });
          else if (kind === "join" && next) {
            select(ben, block.id, offset % 2 ? 0 : length, next.id, 0);
            ben.run("deleteBackward");
          } else if (kind === "over") {
            select(ben, block.id, offset % 2 ? 0 : offset % (length + 1), block.id, length);
            ben.run("insertText", { text: "New " });
          } else {
            select(ben, block.id, kind === "backspace" ? 0 : offset % (length + 1));
            if (kind === "type") ben.run("insertText", { text: "xy" });
            else if (kind === "enter") ben.run("splitBlock");
            else if (kind === "backspace") ben.run("deleteBackward");
            else if (kind === "list") ben.run("toggleList", { type: offset % 2 ? "bullet_list" : "ordered_list" });
            else if (kind === "container") ben.run("toggleContainer", { type: "blockquote" });
          }
          pair.settle();
        }
        if (turn >= steps.length) someoneChanges();
        benDoes(...walk);
        for (let i = 0; i < 40 && benDoes("undo")[0]; i++);
        expect(textsOf(ben).filter((text) => text !== "")).toEqual(["First", "Second", "Third"]);
        expect(textsOf(ann)).toEqual(textsOf(ben));
      }),
      {
        numRuns: propertyRuns(),
        // Undos that were refused because items no longer fit in their list (#1133).
        examples: [
          [[{ kind: "remove", at: 0, offset: 0 }, { kind: "list", at: 0, offset: 3 }, { kind: "list", at: 0, offset: 0 }, { kind: "remove", at: 0, offset: 0 }], 3, { kind: "list", at: 0 }, []],
          [[{ kind: "list", at: 8, offset: 0 }, { kind: "remove", at: 0, offset: 0 }, { kind: "enter", at: 7, offset: 0 }, { kind: "join", at: 0, offset: 0 }], 4, { kind: "list", at: 3 }, []],
          [[{ kind: "list", at: 0, offset: 3 }, { kind: "remove", at: 2, offset: 2 }, { kind: "remove", at: 9, offset: 3 }, { kind: "enter", at: 8, offset: 8 }, { kind: "backspace", at: 0, offset: 1 }], 5, { kind: "list", at: 5 }, ["redo", "redo"]],
        ],
      },
    );
  });

  it("takes out typed text that a redone Enter parted, with someone's paste between", () => {
    const { pair, ann, ben, benDoes } = open("Plans", "Other");
    select(ben, "line0", 5);
    ben.run("insertText", { text: " for today" });
    select(ben, "line0", 9);
    ben.run("splitBlock");
    pair.settle();
    expect(benDoes("undo", "undo", "redo", "redo")).toEqual([true, true, true, true]);
    select(ann, "line0", 9);
    ann.run("insertContent", { blocks: [line("a", "Aa"), line("b", "Bb")] });
    pair.settle();
    // Joining the lines again would have to go past what was pasted between them.
    expect(benDoes("undo", "undo")).toEqual([false, true]);
    expect(textsOf(ann)).toEqual(["PlansAa", "Bb", "", "Other"]);
  });
});
