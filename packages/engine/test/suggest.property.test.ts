import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createEditor, findSuggestions, isTextRun, normalizeDoc, validateDoc } from "../src/index.ts";
import type { Actor, Block, Doc, Editor, Inline, Mark, Operation } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

const user: Actor = { kind: "user", id: "u1" };
const other: Actor = { kind: "agent", id: "helper", model: "m1" };

// A document is blocks of units: a character or an atom, each maybe bold.
interface Unit {
  readonly atom: boolean;
  readonly char: string;
  readonly bold: boolean;
}

const unitArb: fc.Arbitrary<Unit> = fc.record({
  atom: fc.integer({ min: 0, max: 7 }).map((n) => n === 0),
  char: fc.constantFrom("a", "b", " ", "é"),
  bold: fc.boolean(),
});

const docArb = fc.array(fc.array(unitArb, { maxLength: 10 }), { minLength: 1, maxLength: 3 });

function toDoc(blocks: readonly (readonly Unit[])[]): Doc {
  return normalizeDoc({
    blocks: blocks.map(
      (units, i): Block => ({
        id: `b${i}`,
        type: "paragraph",
        content: units.map((unit): Inline => {
          const marks: Mark[] = unit.bold ? [{ type: "bold" }] : [];
          const base = unit.atom ? { type: "mention", attrs: { id: "x" } } : { text: unit.char };
          return marks.length ? { ...base, marks } : base;
        }),
      }),
    ),
  });
}

// An edit in the coordinates of the text as it would read once every suggestion is accepted:
// the same edit is made directly on a plain editor, and as a suggestion on another one.
type Edit =
  | { readonly kind: "insert"; readonly block: number; readonly at: number; readonly inlines: readonly Inline[] }
  | { readonly kind: "delete"; readonly block: number; readonly from: number; readonly to: number }
  | { readonly kind: "replace"; readonly block: number; readonly from: number; readonly to: number; readonly inlines: readonly Inline[] };

const inlinesArb: fc.Arbitrary<readonly Inline[]> = fc.oneof(
  fc.constantFrom("x", "yz", "é", " w").map((text): readonly Inline[] => [{ text }]),
  fc.constant<readonly Inline[]>([{ type: "mention", attrs: { id: "m" } }]),
  fc.constant<readonly Inline[]>([{ text: "p" }, { type: "mention", attrs: { id: "m" } }, { text: "q" }]),
);

const editArb: fc.Arbitrary<Edit> = fc.oneof(
  fc.record({ kind: fc.constant("insert" as const), block: fc.nat(9), at: fc.nat(99), inlines: inlinesArb }),
  fc.record({ kind: fc.constant("delete" as const), block: fc.nat(9), from: fc.nat(99), to: fc.nat(99) }),
  fc.record({ kind: fc.constant("replace" as const), block: fc.nat(9), from: fc.nat(99), to: fc.nat(99), inlines: inlinesArb }),
);

const lengthOf = (inline: Inline) => (isTextRun(inline) ? inline.text.length : 1);

const hasMark = (inline: Inline, type: string) => (inline.marks ?? []).some((mark) => mark.type === type);

/** Offsets, in the suggestion document, of the units that read as present once every suggestion is accepted. */
function visibleOffsets(block: Block): number[] {
  const offsets: number[] = [];
  let pos = 0;
  for (const inline of block.content ?? []) {
    for (let i = 0; i < lengthOf(inline); i++) if (!hasMark(inline, "deletion")) offsets.push(pos + i);
    pos += lengthOf(inline);
  }
  return offsets;
}

/** How many units in [from, to) are the editor's own pending insertion: removing those removes them for real. */
function ownInsertionUnits(block: Block, from: number, to: number): number {
  let count = 0;
  let pos = 0;
  for (const inline of block.content ?? []) {
    const start = pos;
    pos += lengthOf(inline);
    if (hasMark(inline, "insertion")) count += Math.max(0, Math.min(to, pos) - Math.max(from, start));
  }
  return count;
}

/**
 * The ops of an edit on one block. `visible` maps the edit's positions (in the text as it reads once
 * suggestions are accepted) to offsets in this document; for a plain document that is the identity.
 */
function opsFor(edit: Edit, block: Block, visible: readonly number[], isSuggestion: boolean): Operation[] {
  const count = visible.length;
  // A position as an offset: right after the unit before it.
  const place = (position: number) => (position === 0 ? 0 : visible[position - 1]! + 1);
  if (edit.kind === "insert") return [{ type: "insert_inline", blockId: block.id, offset: place(edit.at % (count + 1)), inlines: edit.inlines }];
  const a = edit.from % (count + 1);
  const b = edit.to % (count + 1);
  const from = Math.min(a, b);
  const to = Math.max(a, b);
  const ops: Operation[] = [];
  let insertAt = place(from);
  if (to > from) {
    const offset = visible[from]!;
    const end = visible[to - 1]! + 1;
    ops.push({ type: "remove_inline", blockId: block.id, offset, length: end - offset });
    // The new text goes after what was struck (a suggestion) or where the text was (a direct edit); the units removed for real are gone by then.
    insertAt = isSuggestion ? end - ownInsertionUnits(block, offset, end) : offset;
  }
  if (edit.kind === "replace") ops.push({ type: "insert_inline", blockId: block.id, offset: insertAt, inlines: edit.inlines });
  return ops;
}

function applyOps(editor: Editor, ops: Operation[]): void {
  if (ops.length === 0) return;
  const result = editor.apply({ ops, actor: user });
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
}

describe("suggestion mode (property)", () => {
  it("rejecting every suggestion gives back the original; accepting every one gives the edits made directly", () => {
    fc.assert(
      fc.property(docArb, fc.array(editArb, { maxLength: 12 }), (blocks, edits) => {
        const original = toDoc(blocks);
        const suggested = createEditor({ doc: original, actor: user, now: () => 0 });
        expect(suggested.run("setSuggesting", { on: true }).ok).toBe(true);
        const direct = createEditor({ doc: original, actor: user, now: () => 0 });
        for (const edit of edits) {
          const index = edit.block % original.blocks.length;
          const plain = direct.doc.blocks[index]!;
          applyOps(direct, opsFor(edit, plain, Array.from({ length: plain.content!.reduce((n, inline) => n + lengthOf(inline), 0) }, (_, i) => i), false));
          const block = suggested.doc.blocks[index]!;
          applyOps(suggested, opsFor(edit, block, visibleOffsets(block), true));
          expect(validateDoc(suggested.doc, suggested.schema).ok).toBe(true);
        }
        const ids = findSuggestions(suggested.doc).map((suggestion) => suggestion.id);
        const rejected = createEditor({ doc: suggested.doc, actor: other });
        const accepted = createEditor({ doc: suggested.doc, actor: other });
        if (ids.length > 0) {
          expect(rejected.run("rejectSuggestions", { suggestions: ids }).ok).toBe(true);
          expect(accepted.run("acceptSuggestions", { suggestions: ids }).ok).toBe(true);
        }
        expect(rejected.doc).toEqual(original);
        expect(accepted.doc).toEqual(direct.doc);
        expect(findSuggestions(accepted.doc)).toEqual([]);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
