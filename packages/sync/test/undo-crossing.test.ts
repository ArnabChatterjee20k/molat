// Undo at the same moment as someone else's edit: text neither of them brought stays, whichever change arrives first (#787).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { textBlocks, type Block, type Doc, type Editor } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { readDoc } from "../src/index.ts";
import { Pair } from "./support/editor-pair.ts";

const p = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const textOf = (block: Block): string => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "*")).join("");
const linesOf = (doc: Doc): string[] => [...textBlocks(doc)].map(textOf);

function putCaret(editor: Editor, blockId: string, offset: number): void {
  const caret = { blockId, offset };
  const result = editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: caret, head: caret } });
  if (!result.ok) throw new Error(result.error.message);
}

function putCaretIn(editor: Editor, text: string, offset: number): void {
  putCaret(editor, [...textBlocks(editor.doc)].find((block) => textOf(block) === text)!.id, offset);
}

const expectSame = (pair: Pair): void => {
  const [a, b] = pair.sides;
  expect(b.editor.doc).toEqual(a.editor.doc);
  for (const { editor, ydoc } of pair.sides) expect(readDoc(ydoc)).toEqual(editor.doc);
};

describe("undoing a suggested paste while someone edits what was pasted", () => {
  const inQuote: readonly (readonly [string, string, Parameters<Editor["run"]>])[] = [
    ["presses Enter in it", "the end", ["splitBlock"]],
    ["puts an image in it", "the end", ["insertAtom", { type: "image", attrs: { src: "https://example.com/a.png" } }]],
    ["types in it", "ZZthe end", ["insertText", { text: "ZZ" }]],
  ];
  it.each(inQuote)("keeps the line it was pasted in when Ben %s", (_, expected, command) => {
    for (const isBenFirst of [false, true]) {
      const pair = new Pair([p("s", "the end")]);
      const [ann, ben] = pair.sides.map(({ editor }) => editor) as [Editor, Editor];
      expect(ann.run("setSuggesting", { on: true }).ok).toBe(true);
      putCaretIn(ann, "the end", 0);
      expect(ann.run("insertContent", { blocks: [p("x", "Buy milk"), { id: "y", type: "blockquote", children: [p("z", "Call Ann")] }] }).ok).toBe(true);
      pair.settle();
      putCaretIn(ben, "Call Ann", 4);
      expect(ben.run(...command).ok).toBe(true);
      if (isBenFirst) pair.settle();
      expect(ann.run("undo").ok).toBe(true);
      pair.settle();
      expectSame(pair);
      if (isBenFirst) expect(linesOf(ann.doc).join("\n")).toContain("the end");
      else expect(linesOf(ann.doc)).toEqual([expected]);
    }
  });
});

it("two changes at once never lose text that neither took out", () => {
  const act = fc.record({ who: fc.constantFrom(0 as const, 1 as const), what: fc.constantFrom("lines", "quote", "enter", "type", "join", "undo", "undo"), line: fc.nat(), offset: fc.nat() });
  fc.assert(
    fc.property(fc.boolean(), fc.array(act, { minLength: 2, maxLength: 4 }), fc.array(act, { minLength: 2, maxLength: 3 }), (isSuggesting, before, atOnce) => {
      const pair = new Pair([p("s", "012"), p("t", "345"), p("v", "678")]);
      if (isSuggesting) pair.sides[0].editor.run("setSuggesting", { on: true });
      const run = ({ who, what, line, offset }: (typeof before)[number]): void => {
        const { editor } = pair.sides[who];
        const lines = [...textBlocks(editor.doc)];
        const block = lines[line % lines.length]!;
        putCaret(editor, block.id, what === "join" ? 0 : offset % (textOf(block).length + 1));
        if (what === "lines") editor.run("insertContent", { blocks: [p("x", "a"), p("y", "bc")] });
        else if (what === "quote") editor.run("insertContent", { blocks: [p("x", "a"), { id: "y", type: "blockquote", children: [p("z", "bc")] }] });
        else if (what === "enter") editor.run("splitBlock");
        else if (what === "type") editor.run("insertText", { text: "d" });
        else if (what === "undo") editor.run("undo");
        else if (block !== lines[0] && textOf(block) !== "") editor.run("deleteBackward");
      };
      for (const each of before) {
        run(each);
        pair.settle();
      }
      atOnce.forEach((each, i) => run({ ...each, who: i === 0 ? 0 : i === 1 ? 1 : each.who }));
      pair.settle();
      expectSame(pair);
      const left = new Set(linesOf(pair.sides[0].editor.doc).join("").replace(/[^0-9]/g, ""));
      expect([...left].sort().join("")).toBe("012345678");
    }),
    {
      numRuns: propertyRuns(),
      // One joins a line into the empty one above it while the other undoes the Enter that made that (#1138).
      examples: [[false, [{ who: 1, what: "enter", line: 0, offset: 0 }, { who: 0, what: "undo", line: 0, offset: 0 }], [{ who: 0, what: "join", line: 1, offset: 0 }, { who: 0, what: "undo", line: 0, offset: 0 }]]],
    },
  );
}, 60_000);
