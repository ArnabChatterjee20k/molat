// A run edits its own copy of a block's content around each edit (#776), where it used to rebuild and
// normalize the whole content for each. Every operation must still do what rebuilding it all does.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { defaultSchema, invertOperations } from "../src/index.ts";
import type { Block, Inline, Mark, Operation } from "../src/index.ts";
import { runOperation, startRun } from "../src/apply-operation.ts";
import type { OperationRun } from "../src/apply-operation.ts";
import { peekSiblings } from "../src/doc-index.ts";
import { contentLength, markSpans, normalizeContent, sliceContent, withMarks } from "../src/inline.ts";
import { attrsEqual } from "../src/json.ts";

const markArb = fc.constantFrom<Mark>(
  { type: "bold" },
  { type: "bold", extra: { later: 1 } },
  { type: "italic" },
  { type: "code" },
  { type: "link", attrs: { href: "https://a.example" } },
  { type: "link", attrs: { href: "https://b.example" } },
  { type: "comment", attrs: { thread: "t1" } },
  { type: "comment", attrs: { thread: "t2" } },
);
/** Not canonical as they are: empty texts, marks in any order and twice, empty mark lists, attrs and extra. */
const looseMarkArb = fc.oneof({ weight: 6, arbitrary: markArb }, { weight: 1, arbitrary: fc.constant<Mark>({ type: "bold", attrs: {} }) });
const marksArb = fc.oneof({ weight: 3, arbitrary: fc.constant({}) }, { weight: 2, arbitrary: fc.array(looseMarkArb, { maxLength: 3 }).map((marks) => ({ marks })) });
const inlineArb: fc.Arbitrary<Inline> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ item: fc.constantFrom({ text: "a" }, { text: "bcd" }, { text: "\u{1F600}" }, { text: "" }, { text: "e", extra: {} }), marks: marksArb }).map(({ item, marks }) => ({ ...item, ...marks })) },
  { weight: 1, arbitrary: marksArb.map((marks) => ({ type: "hard_break", ...marks })) },
);
const contentArb = fc.array(inlineArb, { maxLength: 25 });

type Edit = { readonly kind: Operation["type"]; readonly at: number; readonly size: number; readonly other: number; readonly inlines: readonly Inline[]; readonly mark: Mark; readonly byAttrs: boolean };
const editArb: fc.Arbitrary<Edit> = fc.record({
  kind: fc.constantFrom<Operation["type"]>("insert_inline", "insert_inline", "remove_inline", "remove_inline", "add_mark", "add_mark", "remove_mark", "split_block", "merge_block"),
  at: fc.nat(999),
  size: fc.constantFrom(0, 1, 2, 5, 1000),
  other: fc.nat(999),
  inlines: fc.array(inlineArb, { maxLength: 3 }),
  mark: markArb,
  byAttrs: fc.boolean(),
});

function operationOf(edit: Edit, blocks: readonly Block[], newBlockId: string): Operation {
  const block = blocks[edit.other % blocks.length]!;
  const blockId = block.id;
  const length = contentLength(block.content!);
  const from = edit.at % (length + 1);
  const to = Math.min(length, from + edit.size);
  switch (edit.kind) {
    case "insert_inline":
      return { type: "insert_inline", blockId, offset: from, inlines: edit.inlines };
    case "remove_inline":
      return { type: "remove_inline", blockId, offset: from, length: to - from };
    case "add_mark":
      return { type: "add_mark", blockId, from, to, mark: edit.mark };
    case "remove_mark":
      return { type: "remove_mark", blockId, from, to, markType: edit.mark.type, ...(edit.byAttrs && edit.mark.attrs ? { attrs: edit.mark.attrs } : {}) };
    case "merge_block":
      return { type: "merge_block", blockId, intoBlockId: blocks[edit.at % blocks.length]!.id };
    default:
      return { type: "split_block", blockId, offset: from, newBlockId };
  }
}

/** The blocks after an operation that applies, and the fields it fills in, with the whole content rebuilt. */
function rebuilt(blocks: readonly Block[], op: Operation): { blocks: Block[]; filled: Record<string, unknown> } {
  const after = [...blocks];
  const at = after.findIndex((block) => "blockId" in op && block.id === op.blockId);
  const block = after[at]!;
  const content = block.content!;
  const length = contentLength(content);
  const between = (from: number, to: number) => sliceContent(content, from, to);
  const put = (next: readonly Inline[]) => (after[at] = { ...block, content: normalizeContent(next) });
  const remark = (from: number, to: number, change: (marks: readonly Mark[]) => readonly Mark[]) => {
    if (from < to) put([...between(0, from), ...between(from, to).map((inline) => withMarks(inline, change(inline.marks ?? []))), ...between(to, length)]);
  };
  switch (op.type) {
    case "insert_inline":
      put([...between(0, op.offset), ...op.inlines, ...between(op.offset, length)]);
      return { blocks: after, filled: { inlines: normalizeContent(op.inlines) } };
    case "remove_inline":
      put([...between(0, op.offset), ...between(op.offset + op.length, length)]);
      return { blocks: after, filled: { removed: normalizeContent(between(op.offset, op.offset + op.length)) } };
    case "add_mark": {
      const conflicts = defaultSchema.exclusions.get(op.mark.type) ?? new Set<string>();
      const overlaps = defaultSchema.marks.get(op.mark.type)?.allowsOverlap === true;
      remark(op.from, op.to, (marks) => {
        const same = marks.find((mark) => mark.type === op.mark.type && attrsEqual(mark.attrs, op.mark.attrs));
        const stays = (mark: Mark) => !conflicts.has(mark.type) && mark !== same && (mark.type !== op.mark.type || (overlaps && !attrsEqual(mark.attrs, op.mark.attrs)));
        return [...marks.filter(stays), same ?? op.mark];
      });
      return { blocks: after, filled: { previous: markSpans(content, op.from, op.to, (mark) => mark.type === op.mark.type || conflicts.has(mark.type)) } };
    }
    case "remove_mark": {
      const matches = (mark: Mark) => mark.type === op.markType && (op.attrs === undefined || attrsEqual(mark.attrs, op.attrs));
      remark(op.from, op.to, (marks) => marks.filter((mark) => !matches(mark)));
      return { blocks: after, filled: { removed: markSpans(content, op.from, op.to, matches) } };
    }
    case "split_block":
      put(between(0, op.offset));
      after.splice(at + 1, 0, { id: op.newBlockId, type: block.type, content: normalizeContent(between(op.offset, length)) });
      return { blocks: after, filled: {} };
    case "merge_block": {
      const into = after.findIndex((other) => other.id === op.intoBlockId);
      const target = after[into]!;
      after[into] = { ...target, content: normalizeContent([...target.content!, ...content]) };
      after.splice(at, 1);
      return { blocks: after, filled: { joinOffset: contentLength(target.content!) } };
    }
    default:
      throw new Error(`Not made here: ${op.type}`);
  }
}

describe("many edits to a block's content in one run", () => {
  it("do what rebuilding the whole content for each does, and so do undoing and redoing them", () => {
    fc.assert(
      fc.property(fc.array(contentArb, { minLength: 1, maxLength: 3 }), fc.boolean(), fc.array(editArb, { minLength: 1, maxLength: 25 }), (contents, isCanonical, edits) => {
        let blocks: readonly Block[] = contents.map((content, i): Block => ({ id: `b${i}`, type: "paragraph", content: isCanonical ? normalizeContent(content) : content }));
        const run: OperationRun = startRun({ blocks }, defaultSchema);
        const done: Operation[] = [];
        const apply = (op: Operation): void => {
          const result = runOperation(run, op);
          if (!result.ok) {
            // The one edit above that can't apply.
            expect(op.type === "merge_block" && op.blockId === op.intoBlockId, result.error.message).toBe(true);
            return;
          }
          const expected = rebuilt(blocks, op);
          blocks = expected.blocks;
          expect(result.value.op).toMatchObject(expected.filled);
          // Without counting as a read, so the next operation goes on editing in place.
          expect(JSON.stringify(peekSiblings(run.view, null))).toBe(JSON.stringify(blocks));
          done.push(result.value.op);
        };
        edits.forEach((edit, i) => apply(operationOf(edit, blocks, `n${i}`)));
        const forward = [...done];
        const inverse = invertOperations(forward);
        if (!inverse.ok) throw new Error(inverse.error.message);
        for (const op of [...inverse.value, ...forward]) if (op.type !== "move_block" && op.type !== "set_block") apply(op);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("keep more inlines than a call takes as arguments", () => {
    const many = Array.from({ length: 200_000 }, (_, i): Inline => (i % 2 ? { text: "a" } : { type: "hard_break" }));
    const run = startRun({ blocks: [{ id: "b", type: "paragraph", content: [{ text: "startend" }] }] }, defaultSchema);
    expect(runOperation(run, { type: "insert_inline", blockId: "b", offset: 5, inlines: many }).ok).toBe(true);
    expect(run.view.doc.blocks[0]!.content!.length).toBe(200_001);
    expect(runOperation(run, { type: "remove_inline", blockId: "b", offset: 5, length: 200_000 }).ok).toBe(true);
    expect(run.view.doc.blocks[0]!.content).toEqual([{ text: "startend" }]);
  });
});
