// A draft maps its selection through many operations at once (#714). It must end up where mapping
// it through each operation in turn, as the engine did before, puts it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { createState, invertOperations, mapPoint } from "../src/index.ts";
import type { AppliedOperation } from "../src/apply-operation.ts";
import type { Block, BlockId, Doc, Operation, Selection } from "../src/index.ts";
import { blockOf, isWithin, outermostOf, siblingsOf, viewOf } from "../src/doc-index.ts";
import type { DocView } from "../src/doc-index.ts";
import { contentLength } from "../src/inline.ts";
import { addOperation, startDraft } from "../src/state.ts";
import type { Draft } from "../src/state.ts";

/** How a selection was mapped before #714: one operation at a time, looking every id up in a list. */
function mapOneAtATime(selection: Selection | null, applied: AppliedOperation): Selection | null {
  if (!selection) return null;
  if (selection.kind === "text") {
    const { anchor, head } = selection;
    const collapsed = anchor.blockId === head.blockId && anchor.offset === head.offset;
    const mappedAnchor = mapPoint(anchor, applied, 1);
    const mappedHead = collapsed ? mappedAnchor : mapPoint(head, applied, 1);
    return mappedAnchor && mappedHead ? { kind: "text", anchor: mappedAnchor, head: mappedHead } : null;
  }
  const { op } = applied;
  const ids: BlockId[] = [];
  for (const id of selection.blockIds) {
    let mapped: BlockId | null = id;
    if (op.type === "merge_block" && id === op.blockId) mapped = op.intoBlockId;
    else if (applied.removedIds?.has(id)) mapped = null;
    if (mapped !== null && !ids.includes(mapped)) ids.push(mapped);
  }
  if (ids.length === 0) return applied.relocation ? { kind: "text", anchor: applied.relocation, head: applied.relocation } : null;
  return { kind: "blocks", blockIds: ids };
}

// Documents of paragraphs in quotes nested up to three deep; ids are given in document order.
type Shape = null | readonly Shape[];
const { shape } = fc.letrec<{ shape: Shape }>((tie) => ({
  shape: fc.oneof({ maxDepth: 3, weight: 3, arbitrary: fc.constant(null) }, { weight: 2, arbitrary: fc.array(tie("shape"), { minLength: 1, maxLength: 4 }) }),
}));
const docArb: fc.Arbitrary<Doc> = fc.array(shape, { minLength: 1, maxLength: 8 }).map((shapes) => {
  let next = 0;
  const build = (item: Shape): Block => {
    const id = `b${next++}`;
    return item ? { id, type: "blockquote", children: item.map(build) } : { id, type: "paragraph", content: [{ text: `text${id}` }] };
  };
  return { blocks: shapes.map(build) };
});

function idsIn(blocks: readonly Block[]): BlockId[] {
  return blocks.flatMap((block) => [block.id, ...idsIn(block.children ?? [])]);
}

const picked = <T>(items: readonly T[], pick: number): T => items[pick % items.length]!;

/** Blocks in any order, nested ones and repeats included, or a text range. */
function selectionFrom(view: DocView, kind: "blocks" | "text", picks: readonly number[]): Selection {
  const ids = idsIn(view.doc.blocks);
  if (kind === "blocks") return { kind, blockIds: picks.map((pick) => picked(ids, pick)) };
  const texts = ids.filter((id) => blockOf(view, id)!.content);
  const pointAt = (pick: number) => ({ blockId: picked(texts, pick), offset: pick % 5 });
  return { kind, anchor: pointAt(picks[0]!), head: pointAt(picks[picks.length - 1]!) };
}

/** The operation three numbers stand for in the doc as it is now; null when it has no block for it. */
function operationFrom(view: DocView, [kind, a, b]: readonly [number, number, number], newId: BlockId): Operation | null {
  const ids = idsIn(view.doc.blocks);
  if (ids.length === 0) return null;
  const texts = ids.filter((id) => blockOf(view, id)!.content);
  const blockId = picked(ids, a);
  if (kind <= 3) return { type: "remove_block", blockId };
  if (kind <= 5) {
    if (texts.length < 2) return null;
    const source = picked(texts, a);
    return { type: "merge_block", blockId: source, intoBlockId: picked(texts.filter((id) => id !== source), b) };
  }
  if (kind === 6) {
    const parents = [null, ...ids.filter((id) => blockOf(view, id)!.children && !isWithin(view, id, blockId))];
    return { type: "move_block", blockId, parentId: picked(parents, b), index: 0 };
  }
  if (kind === 7) return { type: "insert_block", parentId: null, index: b % (siblingsOf(view, null).length + 1), block: { id: newId, type: "paragraph", content: [{ text: "new" }] } };
  if (texts.length === 0) return null;
  const text = picked(texts, a);
  return kind === 8 ? { type: "split_block", blockId: text, offset: b % (contentLength(blockOf(view, text)!.content!) + 1), newBlockId: newId } : { type: "insert_inline", blockId: text, offset: 0, inlines: [{ text: "x" }] };
}

const editsArb = fc.array(fc.tuple(fc.tuple(fc.nat(9), fc.nat(99), fc.nat(99)), fc.boolean()), { minLength: 1, maxLength: 20 });
const selectionArb = fc.tuple(fc.constantFrom("blocks" as const, "blocks" as const, "text" as const), fc.array(fc.nat(99), { minLength: 1, maxLength: 12 }));

describe("mapping a selection through many operations", () => {
  it("gives what mapping it through each in turn gives, on the way there, back (undo) and there again (redo)", () => {
    fc.assert(
      fc.property(docArb, selectionArb, editsArb, (doc, [kind, picks], edits) => {
        const selection = selectionFrom(viewOf(doc), kind, picks);
        const draft: Draft = startDraft(createState({ doc, selection }), { kind: "user", id: "u" });
        let expected: Selection | null = selection;
        const run = (op: Operation, isRead: boolean): Operation => {
          const applied = addOperation(draft, op);
          if (!applied.ok) throw new Error(`${applied.error.code}: ${applied.error.message}`);
          expected = mapOneAtATime(expected, applied.value);
          // Read after some operations only, so runs of every length are mapped at once.
          if (isRead) expect(draft.selection).toEqual(expected);
          return applied.value.op;
        };
        const done: Operation[] = [];
        edits.forEach(([edit, isRead], i) => {
          const op = operationFrom(draft.run.view, edit, `n${i}`);
          if (op) done.push(run(op, isRead));
        });
        expect(draft.selection).toEqual(expected);
        const inverse = invertOperations(done);
        if (!inverse.ok) throw new Error(inverse.error.message);
        // From the selection as it was, and again from where the edits left it.
        for (const from of [draft.selection, selection]) {
          if (from === selection && draft.selection) draft.selection = expected = selectionFrom(draft.run.view, kind, picks);
          inverse.value.forEach((op, i) => run(op, edits[i % edits.length]![1]));
          expect(draft.selection).toEqual(expected);
          done.forEach((op, i) => run(op, edits[i % edits.length]![1]));
          expect(draft.selection).toEqual(expected);
        }
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("finds the outermost of the selected blocks as comparing every pair does", () => {
    fc.assert(
      fc.property(docArb, fc.array(fc.nat(99), { maxLength: 12 }), (doc, picks) => {
        const view = viewOf(doc);
        const ids = picks.map((pick) => picked(idsIn(doc.blocks), pick));
        expect(outermostOf(view, ids)).toEqual(ids.filter((id) => !ids.some((other) => other !== id && isWithin(view, id, other))));
      }),
      { numRuns: propertyRuns() },
    );
  });
});
