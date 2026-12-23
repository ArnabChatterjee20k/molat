// Hundreds of suggestions in one paragraph, resolved in one go by one of two people on the document (#792).
import { describe, expect, it } from "vitest";
import { contentText, findSuggestions, type Block, type Inline } from "@molat/engine";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { Pair } from "./support/editor-pair.ts";

const author = { kind: "user", id: "ann" };
const COUNT = 1000;
const ids = Array.from({ length: COUNT }, (_, i) => `s${i}`);

/** A paragraph with each of its words replaced: "old" struck, "new" suggested. */
function replacedWords(): Block {
  const content: Inline[] = [];
  for (const suggestion of ids) {
    content.push({ text: "new", marks: [{ type: "insertion", attrs: { suggestion, author } }] }, { text: "old", marks: [{ type: "deletion", attrs: { suggestion, author } }] }, { text: " " });
  }
  return { id: "p", type: "paragraph", content };
}

function expectOk(result: { ok: boolean; error?: { message: string } }): void {
  if (!result.ok) throw new Error(result.error?.message);
}

describe("many suggestions in one paragraph, with two people", () => {
  for (const [command, word] of [["acceptSuggestions", "new "], ["rejectSuggestions", "old "]] as const) {
    it(`${command} reaches the other person and keeps what they typed meanwhile`, () => {
      let fastest = Infinity;
      for (let run = 0; run < 3; run++) {
        const pair = new Pair([replacedWords()]);
        const [reviewer, typist] = pair.sides;
        typist.editor.apply({ ops: [], actor: typist.editor.actor, selectionAfter: { kind: "text", anchor: { blockId: "p", offset: COUNT * 7 }, head: { blockId: "p", offset: COUNT * 7 } } });
        expectOk(typist.editor.run("insertText", { text: "end" }));
        const start = performance.now();
        expectOk(reviewer.editor.run(command, { suggestions: ids }));
        pair.settle();
        fastest = Math.min(fastest, performance.now() - start);
        pair.expectEditorsMatch();
        for (const { editor } of pair.sides) {
          expect(contentText(editor.doc.blocks[0]!.content!)).toBe(`${word.repeat(COUNT)}end`);
          expect(findSuggestions(editor.doc)).toEqual([]);
        }
        expectOk(reviewer.editor.run("undo"));
        pair.settle();
        pair.expectEditorsMatch();
        for (const { editor } of pair.sides) expect(contentText(editor.doc.blocks[0]!.content!)).toBe(`${"newold ".repeat(COUNT)}end`);
      }
      expect(fastest).toBeLessThan(timeBudgetMs());
    });
  }
});
