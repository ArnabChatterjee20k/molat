import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createEditor, findBlockSuggestions, findSuggestions, isTextRun, normalizeDoc, textBlocks, validateDoc } from "../src/index.ts";
import type { Actor, Attrs, Block, Doc, Editor, Inline, Mark, Operation } from "../src/index.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";

const user: Actor = { kind: "user", id: "u1" };
const second: Actor = { kind: "user", id: "u2" };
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

const isBy = (author: unknown, actor: Actor) => typeof author === "object" && author !== null && (author as Actor).kind === actor.kind && (author as Actor).id === actor.id;

/** How many units in [from, to) are `actor`'s own pending insertion: removing those removes them for real. */
function ownInsertionUnits(block: Block, from: number, to: number, actor: Actor = user): number {
  let count = 0;
  let pos = 0;
  for (const inline of block.content ?? []) {
    const start = pos;
    pos += lengthOf(inline);
    if ((inline.marks ?? []).some((mark) => mark.type === "insertion" && isBy(mark.attrs?.author, actor))) count += Math.max(0, Math.min(to, pos) - Math.max(from, start));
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

// Block edits, in the coordinates of the document as it would read once every suggestion is
// accepted: a "logical" block is a top-level block and the blocks after it suggested to join it.
type BlockEdit =
  | Edit
  | { readonly kind: "split"; readonly block: number; readonly at: number }
  | { readonly kind: "join"; readonly block: number }
  | { readonly kind: "remove"; readonly block: number }
  | { readonly kind: "retype"; readonly block: number; readonly to: { readonly type: string; readonly attrs?: Attrs } }
  | { readonly kind: "insertBlock"; readonly block: number; readonly inlines: readonly Inline[] };

const blockEditArb: fc.Arbitrary<BlockEdit> = fc.oneof(
  editArb,
  fc.record({ kind: fc.constant("split" as const), block: fc.nat(9), at: fc.nat(99) }),
  fc.record({ kind: fc.constant("join" as const), block: fc.nat(9) }),
  fc.record({ kind: fc.constant("remove" as const), block: fc.nat(9) }),
  fc.record({
    kind: fc.constant("retype" as const),
    block: fc.nat(9),
    to: fc.constantFrom<{ type: string; attrs?: Attrs }>({ type: "paragraph" }, { type: "heading", attrs: { level: 1 } }, { type: "heading", attrs: { level: 2 } }),
  }),
  fc.record({ kind: fc.constant("insertBlock" as const), block: fc.nat(9), inlines: inlinesArb }),
);

/** The visible units of a logical block: where each sits in the suggestion document. */
interface UnitPlace {
  readonly blockId: string;
  readonly offset: number;
}

/** Top-level blocks grouped into logical blocks: each block, followed by the blocks suggested to join it. One suggested for removal is in none. */
function logicalBlocks(doc: Doc): Block[][] {
  const runs: Block[][] = [];
  for (const block of doc.blocks) {
    if (block.suggestion?.kind === "remove") continue;
    if (block.suggestion?.kind === "join" && runs.length > 0) runs[runs.length - 1]!.push(block);
    else runs.push([block]);
  }
  return runs;
}

function unitsOf(run: readonly Block[]): UnitPlace[] {
  return run.flatMap((block) => visibleOffsets(block).map((offset) => ({ blockId: block.id, offset })));
}

/** The ops of a block edit on the suggestion document and on the direct one, or null when the edit doesn't apply. */
function blockOpsFor(edit: BlockEdit, suggested: Doc, direct: Doc, newId: () => string, actor: Actor): { suggested: Operation[]; direct: Operation[] } | null {
  const runs = logicalBlocks(suggested);
  const index = edit.block % runs.length;
  const run = runs[index]!;
  const plain = direct.blocks[index]!;
  const units = unitsOf(run);
  const count = units.length;
  const blockById = new Map(run.map((block) => [block.id, block]));
  // A position as a point: right after the unit before it.
  const place = (position: number): UnitPlace => (position === 0 ? { blockId: run[0]!.id, offset: 0 } : { blockId: units[position - 1]!.blockId, offset: units[position - 1]!.offset + 1 });
  switch (edit.kind) {
    case "insert": {
      const at = edit.at % (count + 1);
      const point = place(at);
      return { suggested: [{ type: "insert_inline", blockId: point.blockId, offset: point.offset, inlines: edit.inlines }], direct: [{ type: "insert_inline", blockId: plain.id, offset: at, inlines: edit.inlines }] };
    }
    case "delete":
    case "replace": {
      const a = edit.from % (count + 1);
      const b = edit.to % (count + 1);
      const from = Math.min(a, b);
      let to = Math.max(a, b);
      const ops: { suggested: Operation[]; direct: Operation[] } = { suggested: [], direct: [] };
      let insertAt = place(from);
      if (to > from) {
        // One physical block at a time: the range ends where the block of its first unit ends.
        const blockId = units[from]!.blockId;
        while (units[to - 1]!.blockId !== blockId) to--;
        const block = blockById.get(blockId)!;
        const offset = units[from]!.offset;
        const end = units[to - 1]!.offset + 1;
        ops.suggested.push({ type: "remove_inline", blockId, offset, length: end - offset });
        ops.direct.push({ type: "remove_inline", blockId: plain.id, offset: from, length: to - from });
        // In the actor's own new block removing is real; elsewhere the actor's own insertions go for real, the rest is struck.
        const isNew = block.suggestion?.kind === "insert" && isBy(block.suggestion.author, actor);
        insertAt = { blockId, offset: isNew ? offset : end - ownInsertionUnits(block, offset, end, actor) };
      }
      if (edit.kind === "replace") {
        ops.suggested.push({ type: "insert_inline", blockId: insertAt.blockId, offset: insertAt.offset, inlines: edit.inlines });
        ops.direct.push({ type: "insert_inline", blockId: plain.id, offset: from, inlines: edit.inlines });
      }
      return ops.suggested.length > 0 ? ops : null;
    }
    case "split": {
      const at = edit.at % (count + 1);
      const point = place(at);
      const id = newId();
      return { suggested: [{ type: "split_block", blockId: point.blockId, offset: point.offset, newBlockId: id }], direct: [{ type: "split_block", blockId: plain.id, offset: at, newBlockId: id }] };
    }
    case "join": {
      if (index === 0) return null;
      const before = runs[index - 1]!;
      return {
        suggested: [{ type: "merge_block", blockId: run[0]!.id, intoBlockId: before[before.length - 1]!.id }],
        direct: [{ type: "merge_block", blockId: plain.id, intoBlockId: direct.blocks[index - 1]!.id }],
      };
    }
    case "remove":
      // The direct document keeps one block, as every command leaves it.
      if (runs.length === 1) return null;
      return { suggested: run.map((block) => ({ type: "remove_block", blockId: block.id })), direct: [{ type: "remove_block", blockId: plain.id }] };
    case "retype":
      return {
        suggested: [{ type: "set_block", blockId: run[0]!.id, blockType: edit.to.type, attrs: edit.to.attrs ?? {} }],
        direct: [{ type: "set_block", blockId: plain.id, blockType: edit.to.type, attrs: edit.to.attrs ?? {} }],
      };
    case "insertBlock": {
      const at = edit.block % (runs.length + 1);
      const physical = at === runs.length ? suggested.blocks.length : suggested.blocks.findIndex((block) => block.id === runs[at]![0]!.id);
      const block = { id: newId(), type: "paragraph", content: edit.inlines };
      return { suggested: [{ type: "insert_block", parentId: null, index: physical, block }], direct: [{ type: "insert_block", parentId: null, index: at, block }] };
    }
  }
}

function suggestingEditor(doc: Doc, actor: Actor): Editor {
  const editor = createEditor({ doc, actor, now: () => 0 });
  expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
  return editor;
}

/**
 * Makes the block edits on a plain editor and as suggestions on another, from the same document.
 * With `bySecond`, edit i is suggested by a second author when `bySecond[i]` is true.
 */
function suggestBlockEdits(blocks: readonly (readonly Unit[])[], edits: readonly BlockEdit[], bySecond: readonly boolean[] = []): { original: Doc; suggested: Doc; direct: Doc } {
  const original = toDoc(blocks);
  let suggested = suggestingEditor(original, user);
  const direct = createEditor({ doc: original, actor: user, now: () => 0 });
  let counter = 0;
  for (const [i, edit] of edits.entries()) {
    const actor = bySecond[i] ? second : user;
    // The author changes: the other one's editor starts from the document as it is.
    if ((actor === second) !== (suggested.actor === second)) suggested = suggestingEditor(suggested.doc, actor);
    const ops = blockOpsFor(edit, suggested.doc, direct.doc, () => `n${++counter}`, actor);
    if (!ops) continue;
    const result = suggested.apply({ ops: ops.suggested, actor });
    // An edit suggestion mode can't make yet (a join onto a block with another pending change) is skipped on both sides.
    if (!result.ok && result.error.code === "suggestion_unsupported") continue;
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
    applyOps(direct, ops.direct);
    expect(validateDoc(suggested.doc, suggested.schema).ok).toBe(true);
    // Each logical block starts with the block the direct document has there, of the same type.
    const heads = logicalBlocks(suggested.doc).map((run) => ({ id: run[0]!.id, type: run[0]!.type, attrs: run[0]!.attrs ?? {} }));
    expect(heads).toEqual(direct.doc.blocks.map((block) => ({ id: block.id, type: block.type, attrs: block.attrs ?? {} })));
  }
  return { original, suggested: suggested.doc, direct: direct.doc };
}

/** Every suggestion id in the doc, text and block ones. */
function suggestionIds(doc: Doc): string[] {
  return [...new Set([...findSuggestions(doc).map((found) => found.id), ...findBlockSuggestions(doc).map((found) => found.suggestion)])];
}

/** Resolves the suggestions one id at a time: `picks` chooses which of those left goes next, `accepts` whether it is accepted. */
function resolveOneByOne(doc: Doc, picks: readonly number[], accepts: (step: number) => boolean): Doc {
  const review = createEditor({ doc, actor: other });
  for (let step = 0; step < 500; step++) {
    const ids = suggestionIds(review.doc);
    if (ids.length === 0) return review.doc;
    const id = ids[(picks[step % Math.max(picks.length, 1)] ?? 0) % ids.length]!;
    const result = review.run(accepts(step) ? "acceptSuggestion" : "rejectSuggestion", { suggestion: id });
    if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
    expect(validateDoc(review.doc, review.schema).ok).toBe(true);
  }
  throw new Error("Resolving one suggestion at a time did not end.");
}

describe("suggestion mode with block edits (property)", () => {
  it("rejecting every suggestion gives back the original; accepting every one gives the edits made directly", () => {
    fc.assert(
      fc.property(docArb, fc.array(blockEditArb, { maxLength: 14 }), (blocks, edits) => {
        const { original, suggested, direct } = suggestBlockEdits(blocks, edits);
        const ids = suggestionIds(suggested);
        const rejected = createEditor({ doc: suggested, actor: other });
        const accepted = createEditor({ doc: suggested, actor: other });
        if (ids.length > 0) {
          expect(rejected.run("rejectSuggestions", { suggestions: ids }).ok).toBe(true);
          expect(accepted.run("acceptSuggestions", { suggestions: ids }).ok).toBe(true);
        }
        expect(rejected.doc).toEqual(original);
        expect(accepted.doc).toEqual(direct);
        expect(findSuggestions(accepted.doc)).toEqual([]);
        expect(findBlockSuggestions(accepted.doc)).toEqual([]);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("the same holds with two authors, resolving one suggestion at a time, in any order; a mix of accepts and rejects always resolves", () => {
    fc.assert(
      fc.property(docArb, fc.array(blockEditArb, { maxLength: 14 }), fc.array(fc.boolean(), { maxLength: 14 }), fc.array(fc.nat(), { maxLength: 30 }), fc.array(fc.boolean(), { minLength: 1, maxLength: 30 }), (blocks, edits, bySecond, picks, decisions) => {
        const { original, suggested, direct } = suggestBlockEdits(blocks, edits, bySecond);
        expect(resolveOneByOne(suggested, picks, () => false)).toEqual(original);
        expect(resolveOneByOne(suggested, picks, () => true)).toEqual(direct);
        expect(suggestionIds(resolveOneByOne(suggested, picks, (step) => decisions[step % decisions.length]!))).toEqual([]);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("a paste of several blocks after them, at any place, holds to the same (#681)", () => {
    const text = (type: string, value: string, attrs?: Attrs): Block => ({ id: "x", type, ...(attrs ? { attrs } : {}), content: [{ text: value }] });
    const pieceArb = fc.constantFrom<Block>(
      text("paragraph", "P"),
      text("heading", "H", { level: 2 }),
      { id: "r", type: "horizontal_rule" },
      { id: "l", type: "bullet_list", children: [{ id: "i", type: "list_item", children: [text("paragraph", "item")] }] },
    );
    const pasteArb = fc.array(pieceArb, { minLength: 1, maxLength: 3 });
    const withoutIds = (doc: Doc): unknown => JSON.parse(JSON.stringify(doc.blocks, (key, value: unknown) => (key === "id" ? undefined : value)));
    fc.assert(
      fc.property(docArb, fc.array(blockEditArb, { maxLength: 8 }), fc.array(fc.boolean(), { maxLength: 8 }), pasteArb, fc.nat(9), fc.nat(99), (blocks, edits, bySecond, pasted, blockPick, atPick) => {
        const { original, suggested, direct } = suggestBlockEdits(blocks, edits, bySecond);
        const runs = logicalBlocks(suggested);
        const index = blockPick % runs.length;
        const units = unitsOf(runs[index]!);
        const at = atPick % (units.length + 1);
        const point = at === 0 ? { blockId: runs[index]![0]!.id, offset: 0 } : { blockId: units[at - 1]!.blockId, offset: units[at - 1]!.offset + 1 };
        const caretAt = (place: UnitPlace) => ({ kind: "text" as const, anchor: place, head: place });
        const editor = createEditor({ doc: suggested, selection: caretAt(point), actor: user, now: () => 0 });
        expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
        const result = editor.run("insertContent", { blocks: pasted });
        if (!result.ok) {
          expect(result.error.code).toBe("suggestion_unsupported");
          return;
        }
        const plain = createEditor({ doc: direct, selection: caretAt({ blockId: direct.blocks[index]!.id, offset: at }), actor: user, now: () => 0 });
        expect(plain.run("insertContent", { blocks: pasted }).ok).toBe(true);
        expect(resolveOneByOne(editor.doc, [], () => false)).toEqual(original);
        const accepted = resolveOneByOne(editor.doc, [], () => true);
        // A line with nothing left in it that has someone else's change pending can't have a second one: it stays, as it is.
        const isOthersEmptied = units.length === 0 && runs[index]!.slice(0, runs[index]!.findIndex(({ id }) => id === point.blockId) + 1).some(({ suggestion }) => suggestion && suggestion.author.id !== user.id);
        const linesOf = (doc: Doc) => [...textBlocks(doc)].map((block) => JSON.stringify(block.content)).filter((line) => line !== "[]");
        if (isOthersEmptied) expect(linesOf(accepted)).toEqual(linesOf(plain.doc));
        else expect(withoutIds(accepted)).toEqual(withoutIds(plain.doc));
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("deletes a range from an own suggested empty block into text someone else suggested joining, without losing the empty block (#732)", () => {
    const atom: Unit = { atom: true, char: "a", bold: false };
    const edits: BlockEdit[] = [
      { kind: "insertBlock", block: 0, inlines: [{ text: "x" }] },
      { kind: "insertBlock", block: 2, inlines: [{ type: "mention", attrs: { id: "m" } }] },
      { kind: "split", block: 6, at: 0 },
      { kind: "split", block: 0, at: 0 },
      { kind: "join", block: 5 },
    ];
    const { original, suggested } = suggestBlockEdits([[], [atom]], edits, [false, false, false, false, true]);
    // "", "x", "", the own empty block, the own mention, and the original one, suggested by the second author to join the mention.
    const [from, , to] = suggested.blocks.slice(-3);
    expect(to!.suggestion).toMatchObject({ kind: "join", author: second });
    const editor = createEditor({ doc: suggested, selection: { kind: "text", anchor: { blockId: from!.id, offset: 0 }, head: { blockId: to!.id, offset: 1 } }, actor: user, now: () => 0 });
    expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
    expect(editor.run("deleteSelection").ok).toBe(true);
    const accepted = resolveOneByOne(editor.doc, [], () => true);
    expect(accepted.blocks.map((block) => block.content)).toEqual([[], [{ text: "x" }], [], []]);
    expect(resolveOneByOne(editor.doc, [], () => false)).toEqual(original);
  });

  it("deleting or typing over a range across blocks after them holds to the same, whatever the range covers (#543)", () => {
    fc.assert(
      fc.property(docArb, fc.array(blockEditArb, { maxLength: 10 }), fc.array(fc.boolean(), { maxLength: 10 }), fc.tuple(fc.nat(9), fc.nat(99)), fc.tuple(fc.nat(9), fc.nat(99)), fc.boolean(), fc.array(fc.nat(), { maxLength: 20 }), (blocks, edits, bySecond, a, b, isTyping, picks) => {
        const { original, suggested, direct } = suggestBlockEdits(blocks, edits, bySecond);
        const runs = logicalBlocks(suggested);
        const ends = [a, b].map(([blockPick, atPick]) => {
          const index = blockPick % runs.length;
          const units = unitsOf(runs[index]!);
          return { index, units, at: atPick % (units.length + 1) };
        });
        ends.sort((x, y) => x.index - y.index || x.at - y.at);
        const [from, to] = ends as [(typeof ends)[number], (typeof ends)[number]];
        if (from.index === to.index) return;
        const pointOf = ({ index, units, at }: (typeof ends)[number]) => (at === 0 ? { blockId: runs[index]![0]!.id, offset: 0 } : { blockId: units[at - 1]!.blockId, offset: units[at - 1]!.offset + 1 });
        const run = (doc: Doc, anchor: UnitPlace, head: UnitPlace, isSuggesting: boolean) => {
          const editor = createEditor({ doc, selection: { kind: "text", anchor, head }, actor: user, now: () => 0 });
          if (isSuggesting) expect(editor.run("setSuggesting", { on: true }).ok).toBe(true);
          return { editor, result: isTyping ? editor.run("insertText", { text: "Z" }) : editor.run("deleteSelection") };
        };
        const { editor, result } = run(suggested, pointOf(from), pointOf(to), true);
        if (!result.ok) {
          expect(result.error.code).toBe("suggestion_unsupported");
          return;
        }
        expect(validateDoc(editor.doc, editor.schema).ok).toBe(true);
        const plain = run(direct, { blockId: direct.blocks[from.index]!.id, offset: from.at }, { blockId: direct.blocks[to.index]!.id, offset: to.at }, false);
        expect(plain.result.ok).toBe(true);
        expect(resolveOneByOne(editor.doc, picks, () => false)).toEqual(original);
        const accepted = resolveOneByOne(editor.doc, picks, () => true);
        // Text only: typed text takes its formatting from the text beside it, and struck text is still beside it.
        // The actor's own suggested new block, emptied by the range, is taken back, so the block it ends in keeps its own type.
        const start = runs[from.index]![0]!.suggestion;
        const takesBack = from.at === 0 && start?.kind === "insert" && isBy(start.author, user);
        // Deleting everything makes the empty line that is left a paragraph, unless someone else's change to it is pending: it stays, as it is.
        const isAllDeleted = !isTyping && accepted.blocks.length === 1 && accepted.blocks[0]!.content!.length === 0;
        const keepsOthersType = isAllDeleted && start !== undefined && !isBy(start.author, user);
        const contentOf = (doc: Doc) => doc.blocks.map(({ type, attrs, content }) => ({ ...(takesBack || keepsOthersType ? {} : { type, attrs: attrs ?? {} }), text: content!.map((inline) => (isTextRun(inline) ? inline.text : "@")).join("") }));
        expect(contentOf(accepted)).toEqual(contentOf(plain.editor.doc));
      }),
      { numRuns: propertyRuns() },
    );
  });
});
