// Redo brings a cancelled answer back after words that someone typed in it offline have arrived (#1302).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { contentText, findBlock, textBlocks, validateDoc, type Block, type Editor } from "@molat/engine";
import { startStreamSession } from "@molat/format";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { readDoc } from "../src/index.ts";
import { Pair } from "./support/editor-pair.ts";

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const plan = "Here is a short plan with words:";
const linesOf = (editor: Editor): string[] => [...textBlocks(editor.doc)].map((block) => contentText(block.content!));
/** The document as nested lists of type and text. */
const shape = (blocks: readonly Block[]): unknown[] => blocks.map(({ type, content, children }) => (children ? { [type]: shape(children) } : contentText(content ?? [])));

/** Ann has an answer written, and Ben has it too. */
function drafted(markdown: string) {
  const pair = new Pair([p("title", "Title"), p("notes", "Notes")]);
  const [ann, ben] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
  const session = startStreamSession({ controller: ann, schema: ann.schema.spec, at: { after: "title" } });
  if (!session.ok) throw new Error(session.error.message);
  expect(session.value.push(`${markdown}\n\nAfter\n\n`).ok).toBe(true);
  pair.settle();
  const type = (editor: Editor, text: string, blockId: string, offset: number): void => {
    const point = { blockId, offset };
    expect(editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point } }).ok).toBe(true);
    expect(editor.run("insertText", { text }).ok).toBe(true);
  };
  /** Everything arrives: both have the same valid document, as has someone who opens it now. */
  const settled = (): string[] => {
    pair.settle();
    pair.expectEditorsMatch();
    expect(ben.doc).toEqual(ann.doc);
    expect(validateDoc(ann.doc, ann.schema).ok).toBe(true);
    const late = new Y.Doc();
    Y.applyUpdate(late, Y.encodeStateAsUpdate(pair.sides[1].ydoc));
    expect(readDoc(late)).toEqual(ann.doc);
    return linesOf(ann);
  };
  const planned = [...textBlocks(ben.doc)].find((block) => contentText(block.content!) === plan)?.id ?? "";
  return { ann, ben, session: session.value, type, settled, planned };
}

describe("redo of a cancelled answer, after someone's words in it arrived", () => {
  const words = [" QQQ", " my own words", "Here is ", "words:", plan.slice(0, 20)];

  it.each(words)("brings the whole paragraph back with %j after it, and undo leaves those words", (typed) => {
    for (const offset of [0, 10, plan.length]) {
      const { ann, ben, session, type, settled, planned } = drafted(plan);
      type(ben, typed, planned, offset);
      expect(session.cancel().ok).toBe(true);
      expect(settled()).toEqual(["Title", typed, "Notes"]);
      for (let round = 0; round < 2; round++) {
        expect(ann.run("redo").ok).toBe(true);
        expect(settled()).toEqual(["Title", plan + typed, "After", "Notes"]);
        expect(ann.run("undo").ok).toBe(true);
        expect(settled()).toEqual(["Title", typed, "Notes"]);
      }
      expect(findBlock(ben.doc, planned)).toBeDefined();
    }
  });

  it("does so in a list, a quote and a table", () => {
    for (const markdown of [`- One\n- ${plan}\n- Three`, `> One\n>\n> ${plan}`, `| A | ${plan} |\n| --- | --- |\n| c | d |`, `- One\n  - ${plan}`]) {
      const { ann, ben, session, type, settled, planned } = drafted(markdown);
      const before = JSON.stringify(shape(ann.doc.blocks));
      type(ben, " my own words", planned, plan.length);
      expect(session.cancel().ok).toBe(true);
      expect(settled(), markdown).toEqual(["Title", " my own words", "Notes"]);
      expect(ann.run("redo").ok).toBe(true);
      settled();
      expect(JSON.stringify(shape(ann.doc.blocks)), markdown).toBe(before.replace(plan, `${plan} my own words`));
    }
  });

  it("does so when they went on typing in that line", () => {
    const { ann, ben, session, type, settled, planned } = drafted(plan);
    type(ben, " my words", planned, plan.length);
    expect(session.cancel().ok).toBe(true);
    settled();
    type(ben, " own", planned, 3);
    expect(settled()).toEqual(["Title", " my own words", "Notes"]);
    expect(ann.run("redo").ok).toBe(true);
    expect(settled()).toEqual(["Title", `${plan} my own words`, "After", "Notes"]);
  });

  it("brings every line of the answer back whole, with all that was typed in it, wherever and whenever that was", () => {
    const step = fc.record({ line: fc.nat(3), at: fc.nat(), word: fc.constantFrom("one", " two", "plan", "a", " with "), isLate: fc.boolean() });
    const answers = ["one plan\n\ntwo plans\n\nwith one", "- one plan\n- two plans\n  - with one", "> one plan\n>\n> two plans\n\nwith one", "| one plan | two plans |\n| --- | --- |\n| with one | c |"];
    fc.assert(
      fc.property(fc.constantFrom(...answers), fc.array(step, { minLength: 1, maxLength: 6 }), (markdown, steps) => {
        const { ann, ben, session, type, settled } = drafted(markdown);
        const own = [...textBlocks(ben.doc)].slice(1, -2).map(({ id, content }) => ({ id, text: contentText(content!) }));
        const typed = new Map<string, number>();
        const typeAll = (isLate: boolean): void => {
          for (const { line, at, word } of steps.filter((each) => each.isLate === isLate)) {
            const { id } = own[line % own.length]!;
            const block = findBlock(ben.doc, id);
            if (!block) continue;
            type(ben, word, id, at % (contentText(block.content!).length + 1));
            typed.set(id, (typed.get(id) ?? 0) + word.length);
          }
        };
        typeAll(false);
        expect(session.cancel().ok).toBe(true);
        settled();
        typeAll(true);
        settled();
        const kept = new Map(own.map(({ id }) => [id, contentText(findBlock(ann.doc, id)?.content ?? [])]));
        expect(ann.run("redo").ok).toBe(true);
        settled();
        for (const { id, text } of own) {
          expect(kept.get(id)!.length).toBe(typed.get(id) ?? 0);
          // Words that hold the whole text already count as that text put back: it doesn't come twice.
          const words = kept.get(id)!;
          expect(contentText(findBlock(ann.doc, id)!.content!)).toBe(words.includes(text) ? words : text + words);
        }
      }),
      { numRuns: propertyRuns() },
    );
  }, 60_000);

  it("puts everything back in the order the answer had, whichever lines they typed in", () => {
    for (const markdown of ["One\n\nTwo\n\nThree\n\nFour", "One\n\n> Two\n>\n> Three\n\nFour", "- One\n- Two\n\nThree\n\n- Four", "One\n\n| Two | Three |\n| --- | --- |\n| Four | Five |"]) {
      const count = markdown.match(/[A-Z]\w+/g)!.length;
      for (let lines = 1; lines < 1 << count; lines++) {
        const { ann, ben, session, type, settled } = drafted(markdown);
        let expected = JSON.stringify(shape(ann.doc.blocks));
        for (const [i, { id, content }] of [...textBlocks(ben.doc)].slice(1, -2).entries()) {
          if (!((lines >> i) & 1)) continue;
          const text = contentText(content!);
          type(ben, ` mine ${i}`, id, text.length);
          expected = expected.replace(`"${text}"`, `"${text} mine ${i}"`);
        }
        expect(session.cancel().ok).toBe(true);
        settled();
        expect(ann.run("redo").ok).toBe(true);
        settled();
        expect(JSON.stringify(shape(ann.doc.blocks))).toBe(expected);
      }
    }
  });
});
