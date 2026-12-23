// Pasting blocks or lines over a selection in lists, quotes and lines while suggesting: accepting gives
// what the same paste does directly, and rejecting the original (#699, #702, #713).
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { contentText, createEditor, defaultSchema, findBlock, findBlockSuggestions, findSuggestions, textBlocks, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, Editor, Selection } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { render } from "./doc-text.ts";

const user: Actor = { kind: "user", id: "u1" };
const other: Actor = { kind: "user", id: "u2" };
const reviewer: Actor = { kind: "user", id: "reviewer" };

const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const pasted: Block[] = [
  paragraph("x", "P"),
  { id: "h", type: "heading", attrs: { level: 2 }, content: [{ text: "H" }] },
  { id: "r", type: "horizontal_rule" },
  { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [paragraph("p", "item")] }] },
];

type Part = { readonly kind: "line" | "quote" | "item" | "nested"; readonly text: string };

/** Lines, quotes and items: items next to each other are one list, and a nested one goes under the item before it. */
function docOf(parts: readonly Part[]): Doc {
  const blocks: Block[] = [];
  parts.forEach(({ kind, text }, i) => {
    const line = paragraph(`b${i}`, text);
    if (kind === "line") blocks.push(line);
    else if (kind === "quote") blocks.push({ id: `q${i}`, type: "blockquote", children: [line] });
    else {
      const item: Block = { id: `i${i}`, type: "list_item", children: [line] };
      const last = blocks.at(-1);
      if (last?.type !== "bullet_list") blocks.push({ id: `l${i}`, type: "bullet_list", children: [item] });
      else if (kind === "item") blocks[blocks.length - 1] = { ...last, children: [...last.children!, item] };
      else {
        const above = last.children!.at(-1)!;
        const [own, list] = above.children!;
        const children = [own!, { id: list?.id ?? `s${i}`, type: "bullet_list", children: [...(list?.children ?? []), item] }];
        blocks[blocks.length - 1] = { ...last, children: [...last.children!.slice(0, -1), { ...above, children }] };
      }
    }
  });
  return createEditor({ doc: { blocks } }).doc;
}

function editorAt(doc: Doc, selection: Selection, isSuggesting: boolean, actor = user): Editor {
  const editor = createEditor({ doc, selection, actor, now: () => 0 });
  editor.run("setSuggesting", { on: isSuggesting });
  return editor;
}

const textOf = (doc: Doc) => [...textBlocks(doc)].map((block) => contentText(block.content!)).join("");
const suggestionsIn = (doc: Doc) => [...new Set([...findSuggestions(doc).map((found) => found.id), ...findBlockSuggestions(doc).map((found) => found.suggestion)])];

function resolve(doc: Doc, command: "acceptSuggestions" | "rejectSuggestions", suggestions = suggestionsIn(doc)): Doc {
  if (suggestions.length === 0) return doc;
  const editor = createEditor({ doc, actor: reviewer });
  const result = editor.run(command, { suggestions });
  if (!result.ok) throw new Error(result.error.message);
  expect(validateDoc(editor.doc, defaultSchema).ok).toBe(true);
  return editor.doc;
}

const partArb = fc.record({ kind: fc.constantFrom<Part["kind"]>("line", "quote", "item", "item", "nested"), text: fc.constantFrom("", "a", "bc", "def") });
const placeArb = fc.record({ line: fc.nat(5), offset: fc.nat(3) });
const editArb = fc.oneof(
  { weight: 3, arbitrary: fc.array(fc.constantFrom(...pasted), { minLength: 1, maxLength: 3 }).map((blocks) => ["insertContent", { blocks }] as const) },
  { weight: 1, arbitrary: fc.constant(["insertText", { text: "X\nY\n" }] as const) },
);

describe("a paste over a selection while suggesting (property)", () => {
  it("accepting gives the direct paste, and rejecting the original, whatever the selection covers", () => {
    fc.assert(
      fc.property(fc.array(partArb, { minLength: 1, maxLength: 5 }), placeArb, placeArb, fc.array(editArb, { minLength: 1, maxLength: 2 }), (parts, anchor, head, edits) => {
        const doc = docOf(parts);
        const lines = [...textBlocks(doc)];
        const pointOf = ({ line, offset }: typeof anchor) => {
          const { id } = lines[line % lines.length]!;
          return { blockId: id, offset: offset % (parts[line % lines.length]!.text.length + 1) };
        };
        const selection: Selection = { kind: "text", anchor: pointOf(anchor), head: pointOf(head) };
        const [suggesting, direct] = [editorAt(doc, selection, true), editorAt(doc, selection, false)];
        for (const [command, args] of edits) {
          const result = suggesting.run(command, args);
          if (!result.ok) {
            expect(["suggestion_unsupported", "schema_violation"]).toContain(result.error.code);
            break;
          }
          expect(direct.run(command, args).ok).toBe(true);
        }
        expect(validateDoc(suggesting.doc, defaultSchema).ok).toBe(true);
        expect(resolve(suggesting.doc, "rejectSuggestions")).toEqual(doc);
        const accepted = resolve(suggesting.doc, "acceptSuggestions");
        // The sub-list of an item whose line is selected to its end can go under the pasted item instead of after it.
        const [start, end] = [anchor, head].map(({ line, offset }) => ({ line: line % parts.length, offset: offset % (parts[line % parts.length]!.text.length + 1) })).sort((a, b) => a.line - b.line || a.offset - b.offset);
        const isEmptied = start!.line !== end!.line && end!.offset === parts[end!.line]!.text.length;
        if (isEmptied && parts[end!.line + 1]?.kind === "nested") expect(textOf(accepted)).toEqual(textOf(direct.doc));
        else expect(render(accepted)).toBe(render(direct.doc));
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("goes in after other suggested edits at the caret wherever it does directly, with the same text", () => {
    const stepArb = fc.constantFrom<readonly [string, Record<string, unknown>?]>(["splitBlock"], ["splitBlock"], ["insertText", { text: "x" }], ["deleteSelection"]);
    fc.assert(
      fc.property(fc.array(partArb, { minLength: 1, maxLength: 5 }), placeArb, placeArb, fc.array(stepArb, { minLength: 1, maxLength: 3 }), editArb, (parts, anchor, head, steps, [command, args]) => {
        const doc = docOf(parts);
        const lines = [...textBlocks(doc)];
        const pointOf = ({ line, offset }: typeof anchor) => ({ blockId: lines[line % lines.length]!.id, offset: offset % (parts[line % lines.length]!.text.length + 1) });
        const selection: Selection = { kind: "text", anchor: pointOf(anchor), head: pointOf(head) };
        const [suggesting, direct] = [editorAt(doc, selection, true), editorAt(doc, selection, false)];
        for (const [step, stepArgs] of steps) if (suggesting.run(step, stepArgs).ok !== direct.run(step, stepArgs).ok) return;
        if (!direct.run(command, args).ok) return;
        const result = suggesting.run(command, args);
        // A block carries one suggestion: over one that has another already, a paste can be refused.
        if (!result.ok) expect(result.error.code).toBe("suggestion_unsupported");
        expect(resolve(suggesting.doc, "rejectSuggestions")).toEqual(doc);
        if (!result.ok) return;
        expect(textOf(resolve(suggesting.doc, "acceptSuggestions"))).toBe(textOf(direct.doc));
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("rejecting what strikes text keeps that text, whatever else is accepted and in which order", () => {
    fc.assert(
      fc.property(fc.array(partArb, { minLength: 1, maxLength: 5 }), placeArb, placeArb, editArb, fc.boolean(), fc.array(fc.nat(99), { minLength: 8, maxLength: 8 }), (parts, anchor, head, [command, args], isStruckByOther, order) => {
        const doc = docOf(parts);
        const lines = [...textBlocks(doc)];
        const pointOf = ({ line, offset }: typeof anchor) => ({ blockId: lines[line % lines.length]!.id, offset: offset % (parts[line % lines.length]!.text.length + 1) });
        const editor = editorAt(doc, { kind: "text", anchor: pointOf(anchor), head: pointOf(head) }, true, isStruckByOther ? other : user);
        let suggested = editor.doc;
        if (isStruckByOther) {
          if (!editor.run("deleteSelection").ok) return;
          suggested = editor.doc;
          const mine = editorAt(suggested, { kind: "text", anchor: pointOf(anchor), head: pointOf(anchor) }, true);
          if (!mine.run(command, args).ok) return;
          suggested = mine.doc;
        } else {
          if (!editor.run(command, args).ok) return;
          suggested = editor.doc;
        }
        const striking = new Set(findSuggestions(suggested).filter(({ deletions }) => deletions.length > 0).map(({ id }) => id));
        // Lines wholly inside the selection are suggested for removal as blocks, with their text.
        for (const { blockId, suggestion, kind } of findBlockSuggestions(suggested)) {
          const block = findBlock(suggested, blockId)!;
          const held = [...textBlocks({ blocks: [block] })].flatMap((line) => line.content!);
          if (kind === "remove" && held.some((inline) => !inline.marks?.some(({ type }) => type === "deletion"))) striking.add(suggestion);
        }
        const ids = suggestionsIn(suggested).map((id, i) => ({ id, at: order[i % order.length]! })).sort((a, b) => a.at - b.at);
        let left = suggested;
        for (const { id } of ids) {
          const review = createEditor({ doc: left, actor: reviewer });
          // One that has to wait for another is refused, and stays as it is.
          if (review.run(striking.has(id) ? "rejectSuggestions" : "acceptSuggestions", { suggestions: [id] }).ok) left = review.doc;
        }
        const letters = (of: Doc) => [...textOf(of)].filter((letter) => /[a-f]/.test(letter)).sort().join("");
        // The pasted "item" has an "e" of its own.
        const added = textOf(left).split("item").length - 1;
        const kept = [...letters(doc), ..."e".repeat(added)].sort().join("");
        // A list pasted into text suggested to join another container takes a copy of it, so keeping the struck text too gives it twice.
        const isCopied = isStruckByOther && command === "insertContent" && JSON.stringify(args).includes("bullet_list") && findBlockSuggestions(suggested).some(({ kind }) => kind === "join");
        if (isCopied) for (const letter of "abcdef") expect(letters(left).split(letter).length).toBeGreaterThanOrEqual(kept.split(letter).length);
        else expect(letters(left)).toBe(kept);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("text someone else suggested after the caret stays theirs: rejecting it takes it out wherever it went", () => {
    fc.assert(
      fc.property(fc.array(partArb, { minLength: 1, maxLength: 4 }), placeArb, fc.nat(3), editArb, (parts, place, at, [command, args]) => {
        const doc = docOf(parts);
        const line = place.line % parts.length;
        const { id } = [...textBlocks(doc)][line]!;
        const caret = (offset: number): Selection => ({ kind: "text", anchor: { blockId: id, offset }, head: { blockId: id, offset } });
        const offset = place.offset % (parts[line]!.text.length + 1);
        const theirs = editorAt(doc, caret(offset), true, other);
        expect(theirs.run("insertText", { text: "THEIRS" }).ok).toBe(true);
        const editor = editorAt(theirs.doc, caret(at % (offset + 1)), true);
        if (!editor.run(command, args).ok) return;
        const left = resolve(editor.doc, "rejectSuggestions", suggestionsIn(theirs.doc));
        expect(render(left)).not.toMatch(/[THEIRS]{2}/);
        expect(resolve(left, "rejectSuggestions")).toEqual(doc);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
