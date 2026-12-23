// One person pastes blocks while suggesting, the other edits the same lines meanwhile: nobody's text goes,
// whether the paste is then accepted or rejected (#699, #702, #713).
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { contentText, createEditor, defaultSchema, findBlockSuggestions, findSuggestions, textBlocks, validateDoc } from "@molat/engine";
import type { Block, Doc, Editor } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { Pair } from "./support/editor-pair.ts";

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const list = (id: string, ...items: Block[][]): Block => ({ id, type: "bullet_list", children: items.map((children, i) => ({ id: `${id}${i}`, type: "list_item", children })) });
// Each letter is in the document once.
const blocks: Block[] = [paragraph("a", "ab"), list("l", [paragraph("b", "cd"), list("s", [paragraph("c", "ef")])], [paragraph("d", "gh")]), paragraph("e", "ij")];
const pasted: Block[] = [paragraph("x", "P"), { id: "r", type: "horizontal_rule" }, list("n", [paragraph("p", "Q")]), { id: "h", type: "heading", attrs: { level: 2 }, content: [{ text: "R" }] }];

const textOf = (doc: Doc) => [...textBlocks(doc)].map((block) => contentText(block.content!)).join("|");
const lettersIn = (text: string) => [...text].filter((letter) => /[a-jZ]/.test(letter)).sort().join("");

function putCaret(editor: Editor, at: { line: number; offset: number }): void {
  const lines = [...textBlocks(editor.doc)];
  const block = lines[at.line % lines.length]!;
  const point = { blockId: block.id, offset: at.offset % (contentText(block.content!).length + 1) };
  editor.apply({ ops: [], actor: editor.actor, selectionAfter: { kind: "text", anchor: point, head: point } });
}

function resolve(doc: Doc, command: "acceptSuggestions" | "rejectSuggestions"): Doc {
  const suggestions = [...new Set([...findSuggestions(doc).map(({ id }) => id), ...findBlockSuggestions(doc).map(({ suggestion }) => suggestion)])];
  if (suggestions.length === 0) return doc;
  const editor = createEditor({ doc, actor: { kind: "user", id: "reviewer" } });
  const result = editor.run(command, { suggestions });
  if (!result.ok) throw new Error(result.error.message);
  return editor.doc;
}

const caretArb = fc.record({ line: fc.nat(6), offset: fc.nat(2) });
const meanwhileArb = fc.constantFrom<[string, Record<string, unknown>?]>(["insertText", { text: "Z" }], ["splitBlock"], ["indent"], ["outdent"], ["deleteBackward"]);

describe("a paste while suggesting, and someone else's edits meanwhile (property)", () => {
  it("both end up with the same document, and no letter that nobody removed is lost", () => {
    fc.assert(
      fc.property(caretArb, fc.array(fc.constantFrom(...pasted), { minLength: 1, maxLength: 3 }), caretArb, meanwhileArb, fc.boolean(), (at, slice, otherAt, [command, args], isJoined) => {
        const pair = new Pair(blocks);
        const [ann, ben] = [pair.sides[0].editor, pair.sides[1].editor];
        ann.run("setSuggesting", { on: true });
        if (isJoined) {
          putCaret(ann, { line: at.line, offset: 0 });
          ann.run("deleteBackward");
          pair.settle();
        }
        putCaret(ann, at);
        ann.run("insertContent", { blocks: slice });
        // Backspace at the start of a line: it joins, and removes no letter.
        putCaret(ben, command === "deleteBackward" ? { line: otherAt.line, offset: 0 } : otherAt);
        ben.run(command, args);
        const before = lettersIn(textOf({ blocks }) + (command === "insertText" ? "Z" : ""));
        pair.settle();
        pair.expectEditorsMatch();
        expect(ann.doc).toEqual(ben.doc);
        for (const review of ["acceptSuggestions", "rejectSuggestions"] as const) {
          const resolved = resolve(ann.doc, review);
          expect(validateDoc(resolved, defaultSchema).ok).toBe(true);
          expect(lettersIn(textOf(resolved)), review).toBe(before);
        }
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("what someone types in or beside text being pasted over stays, accepted or rejected", () => {
    fc.assert(
      fc.property(caretArb, caretArb, fc.array(fc.constantFrom(...pasted), { minLength: 1, maxLength: 3 }), caretArb, fc.boolean(), (from, to, slice, otherAt, isLater) => {
        const pair = new Pair(blocks);
        const [ann, ben] = [pair.sides[0].editor, pair.sides[1].editor];
        ann.run("setSuggesting", { on: true });
        putCaret(ann, from);
        const { selection } = ann;
        putCaret(ann, to);
        if (selection.kind !== "text" || ann.selection.kind !== "text") return;
        ann.apply({ ops: [], actor: ann.actor, selectionAfter: { ...selection, head: ann.selection.head } });
        ann.run("insertContent", { blocks: slice });
        if (isLater) pair.settle();
        // By id: the paste may have put lines before it.
        const original = [...textBlocks({ blocks })];
        const { id, content } = original[otherAt.line % original.length]!;
        const point = { blockId: id, offset: otherAt.offset % (contentText(content!).length + 1) };
        if (![...textBlocks(ben.doc)].some((block) => block.id === id)) return;
        ben.apply({ ops: [], actor: ben.actor, selectionAfter: { kind: "text", anchor: point, head: point } });
        // A line wholly inside the selection is suggested for removal as a block, with whatever it holds by then.
        const at = [from, to, otherAt].map(({ line }) => line % original.length);
        if (at[2]! > Math.min(at[0]!, at[1]!) && at[2]! < Math.max(at[0]!, at[1]!)) return;
        ben.run("insertText", { text: "Z" });
        pair.settle();
        pair.expectEditorsMatch();
        expect(ann.doc).toEqual(ben.doc);
        expect(lettersIn(textOf(resolve(ann.doc, "rejectSuggestions")))).toBe(lettersIn(textOf({ blocks }) + "Z"));
        expect(textOf(resolve(ann.doc, "acceptSuggestions"))).toContain("Z");
      }),
      { numRuns: propertyRuns() },
    );
  });
});
