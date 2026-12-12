import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { normalizeDoc } from "../src/index.ts";
import type { Attrs, Block, Doc, Inline, Mark } from "../src/index.ts";

// Names no schema in this repo defines, as a newer client or a missing plugin would send them.
const name = fc.constantFrom("future_block", "callout_v9", "x-widget", "bold", "paragraph", "constructor", "__proto__");
const attrs: fc.Arbitrary<Attrs | undefined> = fc.option(fc.dictionary(fc.constantFrom("tone", "level", "data-x", "__proto__", "constructor"), fc.oneof(fc.string({ maxLength: 4 }), fc.integer(), fc.boolean(), fc.constant(null)), { maxKeys: 3 }), { nil: undefined });
const mark: fc.Arbitrary<Mark> = fc.record({ type: name, attrs }, { requiredKeys: ["type"] }).map((m) => (m.attrs === undefined ? { type: m.type } : m));
const marks = fc.option(fc.array(mark, { maxLength: 3 }), { nil: undefined });
const inline: fc.Arbitrary<Inline> = fc.oneof(
  fc.record({ text: fc.string({ maxLength: 4 }), marks }).map((t) => (t.marks === undefined ? { text: t.text } : t)),
  fc.record({ type: name, attrs, marks }).map((a) => Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined)) as unknown as Inline),
);
let nextId = 0;
const block: fc.Arbitrary<Block> = fc.letrec((tie) => ({
  block: fc.record({ type: name, attrs, content: fc.option(fc.array(inline, { maxLength: 4 }), { nil: undefined }), children: fc.option(fc.array(tie("block") as fc.Arbitrary<Block>, { maxLength: 2 }), { nil: undefined }) }, { requiredKeys: ["type"] }).map((b) => {
    const out: Record<string, unknown> = { id: `b${nextId++}`, type: b.type };
    for (const key of ["attrs", "content", "children"] as const) if (b[key] !== undefined) out[key] = b[key];
    return out as unknown as Block;
  }),
})).block;

/** Everything a block tree says, in a form normalization must keep: per character its marks, atoms with their attrs, block types and non-empty attrs. */
function meaning(blocks: readonly Block[]): unknown[] {
  const out: unknown[] = [];
  const markKey = (list: readonly Mark[] | undefined) => (list ?? []).map((m) => JSON.stringify([m.type, Object.entries(m.attrs ?? {}).sort()])).sort().filter((k, i, all) => all.indexOf(k) === i);
  for (const b of blocks) {
    out.push(["block", b.id, b.type, Object.entries(b.attrs ?? {}).sort()]);
    for (const i of b.content ?? []) {
      if ("text" in i) for (const ch of i.text) out.push(["char", ch, markKey(i.marks)]);
      else out.push(["atom", i.type, Object.entries(i.attrs ?? {}).sort(), markKey(i.marks)]);
    }
    out.push(["children", ...meaning(b.children ?? [])]);
  }
  return out;
}

describe("normalizeDoc and content no schema knows", () => {
  it("never removes or changes unknown block types, marks, atoms or attrs", () => {
    fc.assert(
      fc.property(fc.array(block, { minLength: 1, maxLength: 4 }), (blocks) => {
        const doc: Doc = { blocks };
        const normalized = normalizeDoc(doc);
        expect(meaning(normalized.blocks)).toEqual(meaning(blocks));
        expect(normalizeDoc(normalized)).toEqual(normalized);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
