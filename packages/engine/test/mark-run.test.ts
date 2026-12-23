// Many mark operations on one block in one remote change are applied together, with the same result as one by one.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";
import type { Block, Inline, Mark, Operation } from "../src/index.ts";

const { applyOperation, applyTransaction, createSchema, createState, defaultSchemaSpec } = await loadCounted(() => import("../src/index.ts"));

const schema = createSchema({ ...defaultSchemaSpec, marks: { ...defaultSchemaSpec.marks, a: { attrs: { n: {} } }, b: { excludes: ["a", "many"] }, many: { attrs: { n: {} }, allowsOverlap: true } } });
const peer = { kind: "user", id: "peer" } as const;
const open = (content: Inline[]) => createState({ schema, doc: { blocks: [{ id: "x", type: "paragraph", content } as Block] } });
const receive = (state: ReturnType<typeof open>, ops: readonly Operation[]) => applyTransaction(state, { ops, actor: peer }, { origin: "remote" });

const mark: fc.Arbitrary<Mark> = fc.oneof(
  fc.constantFrom<Mark>({ type: "bold" }, { type: "code" }, { type: "b" }, { type: "unknown" }, { type: "unknown", extra: { later: 1 } }, { type: "bold", attrs: {} }),
  fc.record({ type: fc.constantFrom("a", "many", "other"), attrs: fc.record({ n: fc.nat(2) }) }),
  fc.record({ type: fc.constant("many"), attrs: fc.record({ n: fc.nat(2) }), extra: fc.record({ later: fc.nat(1) }) }),
);
const inline: fc.Arbitrary<Inline> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ text: fc.constantFrom("one", "a", "x😀y", "😀"), marks: fc.array(mark, { maxLength: 1 }) }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("hard_break"), marks: fc.array(mark, { maxLength: 1 }) }) },
);

describe("many mark operations at once", () => {
  it("give the same document and the same operations as one by one", () => {
    fc.assert(
      fc.property(fc.array(inline, { minLength: 1, maxLength: 5 }), fc.array(fc.record({ from: fc.nat(8), size: fc.integer({ min: 1, max: 8 }), mark, isAdd: fc.boolean(), withAttrs: fc.boolean(), isRepeated: fc.boolean() }), { minLength: 8, maxLength: 24 }), (content, steps) => {
        const state = open(content);
        const length = state.doc.blocks[0]!.content!.reduce((size, item) => size + ("text" in item ? (item.text as string).length : 1), 0);
        const ops: Operation[] = [];
        for (const { from, size, mark, isAdd, withAttrs, isRepeated } of steps) {
          const before = ops.at(-1) as { from: number; to: number } | undefined;
          const range = isRepeated && before ? { from: before.from, to: before.to } : { from: Math.min(from, length), to: Math.min(from + size, length) };
          ops.push(isAdd ? { type: "add_mark", blockId: "x", ...range, mark } : { type: "remove_mark", blockId: "x", ...range, markType: mark.type, ...(withAttrs ? { attrs: mark.attrs ?? {} } : {}) });
        }
        let doc = state.doc;
        const filled = ops.map((op) => {
          const result = applyOperation(doc, op, schema);
          if (!result.ok) throw new Error(result.error.message);
          doc = result.value.doc;
          return result.value.operation;
        });
        const result = receive(state, ops);
        if (!result.ok) return expect(result.error.code).toBe("schema_violation");
        expect(result.value.transaction.ops).toEqual(filled);
        expect(result.value.state.doc).toEqual(doc);
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("say which operation can't be applied", () => {
    const ops: Operation[] = Array.from({ length: 12 }, (_, i) => ({ type: "add_mark", blockId: "x", from: 0, to: i === 10 ? 99 : 2, mark: { type: `m${i}` } }));
    expect(receive(open([{ text: "one" }]), ops)).toMatchObject({ ok: false, error: { code: "offset_out_of_range", details: { opIndex: 10 } } });
  });

  it.each<[string, (i: number) => Mark]>([
    ["of a type each", (i) => ({ type: `m${i}` })],
    ["of one type", (i) => ({ type: "many", attrs: { n: i } })],
  ])("take work that follows the marks there are after them: %s", (_, markOf) => {
    const made = (count: number) => {
      // Every other run is bold, so the marks go on many runs.
      const state = open(Array.from({ length: 100 }, (_, i) => ({ text: "ab", ...(i % 2 === 0 ? { marks: [{ type: "bold" }] } : {}) })));
      return { state, ops: Array.from({ length: count }, (_, i): Operation => ({ type: "add_mark", blockId: "x", from: 0, to: 200, mark: markOf(i) })) };
    };
    const [small, large] = [made(100), made(800)];
    expect(receive(large.state, large.ops)).toMatchObject({ ok: true });
    const growth = measureGrowth(() => receive(small.state, small.ops), () => receive(large.state, large.ops));
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  });
});
