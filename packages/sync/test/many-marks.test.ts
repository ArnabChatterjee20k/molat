// Text under thousands of marks, which peers can add over several updates, is read in linear work.
// The work is counted, not timed (test-support/step-count.ts), so the code under test is loaded through loadCounted.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import * as Y from "yjs";
import type { Mark } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { attributesToMarks, bindEditor, bindYDoc, createEditor, defaultSchemaSpec, markEncodingFor, markKey, readDoc } = await loadCounted(async () => ({
  ...(await import("@molat/engine")),
  ...(await import("../src/index.ts")),
  ...(await import("../src/layout.ts")),
}));

const markKeyOf = (mark: Mark): string => markKey(mark, markEncodingFor(defaultSchemaSpec));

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

describe("text in many formatted runs", () => {
  /** A block of `runs` runs, every other one bold, bound in two documents. */
  const bound = (runs: number) => {
    const [mine, theirs] = [new Y.Doc(), new Y.Doc()];
    const writer = bindYDoc(mine, { onRemoteTransaction: () => {} });
    const content = Array.from({ length: runs }, (_, i) => ({ text: "ab", ...(i % 2 === 0 ? { marks: [{ type: "bold" }] } : {}) }));
    writer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "a", type: "paragraph", content } }]);
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
    bindYDoc(theirs, { onRemoteTransaction: () => {} });
    mine.on("update", (update: Uint8Array) => Y.applyUpdate(theirs, update));
    return { runs, writer };
  };

  it.each<[string, (doc: ReturnType<typeof bound>) => void]>([
    ["one mark over all of it", ({ writer, runs }) => writer.applyOperations([{ type: "add_mark", blockId: "a", from: 1, to: 2 * runs - 1, mark: { type: "link", attrs: { href: "x" } } }])],
    ["one mark removed from all of it", ({ writer, runs }) => writer.applyOperations([{ type: "remove_mark", blockId: "a", from: 0, to: 2 * runs, markType: "bold" }])],
    ["all but its ends deleted", ({ writer, runs }) => writer.applyOperations([{ type: "remove_inline", blockId: "a", offset: 1, length: 2 * runs - 2 }])],
  ])("is edited and received in linear work: %s", (_, edit) => {
    const [small, large] = [bound(500), bound(4000)];
    const growth = measureGrowth(() => edit(small), () => edit(large));
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  });
});

describe("a peer's change to the marks of text in many runs", () => {
  const runs = 100;
  /** An open editor on a line in which every other letter is bold, and what a peer's change to its marks sends. */
  const received = (before: Record<string, unknown>, change: Record<string, unknown>) => {
    const [mine, theirs] = [new Y.Doc(), new Y.Doc()];
    const writer = bindYDoc(theirs, { onRemoteTransaction: () => {} });
    writer.applyOperations([{ type: "insert_block", parentId: null, index: 0, block: { id: "a", type: "paragraph", content: [{ text: "ab".repeat(runs) }] } }]);
    writer.destroy();
    const [text] = theirs.getMap<Y.Text>("texts").values();
    theirs.transact(() => {
      for (let i = 0; i < runs; i++) text!.format(1 + 2 * i, 1, { bold: true });
      text!.format(1, 2 * runs, before);
    });
    Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs));
    const editor = createEditor({ doc: readDoc(mine), actor: { kind: "user", id: "ann" } });
    bindEditor(mine, editor);
    const seen = Y.encodeStateVector(theirs);
    text!.format(1, 2 * runs, change);
    const update = Y.encodeStateAsUpdate(theirs, seen);
    return { receive: () => Y.applyUpdate(mine, update), expectSame: () => expect(editor.doc).toEqual(readDoc(mine)), marks: () => editor.doc.blocks[0]!.content![0]!.marks!.length };
  };
  const named = (count: number, value: (i: number) => unknown, key = (i: number) => `later${i}`) => Object.fromEntries(Array.from({ length: count }, (_, i) => [key(i), value(i)]));
  const commentKey = (i: number): string => markKeyOf({ type: "comment", attrs: { thread: `t${i}` } });

  it.each<[string, (count: number) => ReturnType<typeof received>, (count: number) => number]>([
    ["marks added", (count) => received({}, named(count, () => true)), (count) => count + 1],
    ["comments added", (count) => received({}, named(count, (i) => ({ thread: `t${i}` }), commentKey)), (count) => count + 1],
    ["marks removed", (count) => received(named(count, () => true), named(count, () => null)), () => 1],
  ])("is received in work that follows how many marks it changes there: %s", (_, make, marksAfter) => {
    const [small, large] = [make(100), make(800)];
    const growth = measureGrowth(small.receive, large.receive);
    large.expectSame();
    expect(large.marks()).toBe(marksAfter(800));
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
