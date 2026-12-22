// Text under thousands of marks, which peers can add over several updates, is read in linear work.
// The work is counted, not timed (test-support/step-count.ts), so the code under test is loaded through loadCounted.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import type { Mark } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { attributesToMarks, bindYDoc, defaultSchemaSpec, markEncodingFor, readDoc } = await loadCounted(async () => ({
  ...(await import("@molat/engine")),
  ...(await import("../src/index.ts")),
  ...(await import("../src/layout.ts")),
}));

const kinds: Record<string, (i: number) => Mark> = {
  comments: (i) => ({ type: "comment", attrs: { thread: `t${i}` } }),
  "unknown mark types": (i) => ({ type: `unknown${i}` }),
};

describe.each([
  ["with no schema", undefined],
  ["with the default schema", defaultSchemaSpec],
])("text under many marks, %s", (_, schema) => {
  it.each(Object.keys(kinds))("%s: reading 8x as many takes about 8x the work", (kind) => {
    const stored = (count: number): Y.Doc => {
      const ydoc = new Y.Doc();
      const binding = bindYDoc(ydoc, { ...(schema === undefined ? {} : { schema }), onRemoteTransaction: () => {} });
      const marks = [...Array.from({ length: count }, (_, i) => kinds[kind]!(i)), { type: "bold" }];
      binding.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "x", type: "paragraph", content: [{ text: "hello", marks }] } }]);
      binding.destroy();
      return ydoc;
    };
    const [small, large] = [stored(500), stored(4000)];
    expect(readDoc(large, schema).blocks[0]!.content![0]!.marks).toHaveLength(4001);
    const growth = measureGrowth(() => readDoc(small, schema), () => readDoc(large, schema));
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  });
});

describe("marks that exclude each other", () => {
  it("shows a mark unless one that wins over it is on the same text", () => {
    // The rule, one pair of types at a time: the one that excludes the other wins, or on a tie the smaller name.
    const specs = { a: { excludes: ["b"] }, b: { excludes: ["a", "c"] }, c: {}, d: { excludes: ["d", "a"], allowsOverlap: true }, e: { excludes: ["c", "f"] } };
    const encoding = markEncodingFor({ ...defaultSchemaSpec, marks: specs });
    const excludes = (x: string, y: string): boolean => ((specs as Record<string, { excludes?: string[] }>)[x]?.excludes ?? []).includes(y);
    const wins = (x: string, y: string): boolean => x !== y && (excludes(x, y) === excludes(y, x) ? excludes(x, y) && x < y : excludes(x, y));
    fc.assert(
      fc.property(fc.uniqueArray(fc.constantFrom("a", "b", "c", "d", "e", "f")), (types) => {
        const shown = attributesToMarks(Object.fromEntries(types.map((type) => [type, true])), encoding).map((mark) => mark.type);
        expect(shown).toEqual(types.filter((type) => !types.some((other) => wins(other, type))).sort());
      }),
      { numRuns: propertyRuns() },
    );
  });
});
