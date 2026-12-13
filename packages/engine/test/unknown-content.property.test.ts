import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, createState, normalizeDoc } from "../src/index.ts";
import type { Actor, Attrs, Block, Doc, EditorState, Inline, Mark, Operation } from "../src/index.ts";

// Names no schema in this repo defines, as a newer client or a missing plugin would send them.
const name = fc.constantFrom("future_block", "callout_v9", "x-widget", "bold", "paragraph", "constructor", "__proto__");
const attrs: fc.Arbitrary<Attrs | undefined> = fc.option(fc.dictionary(fc.constantFrom("tone", "level", "data-x", "__proto__", "constructor"), fc.oneof(fc.string({ maxLength: 4 }), fc.integer(), fc.boolean(), fc.constant(null)), { maxKeys: 3 }), { nil: undefined });
const extra = attrs;
const defined = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
const mark: fc.Arbitrary<Mark> = fc.record({ type: name, attrs, extra }, { requiredKeys: ["type"] }).map((m) => defined(m));
const marks = fc.option(fc.array(mark, { maxLength: 3 }), { nil: undefined });
const inline: fc.Arbitrary<Inline> = fc.oneof(
  fc.record({ text: fc.string({ maxLength: 4 }), marks, extra }).map((t) => defined(t) as Inline),
  fc.record({ type: name, attrs, marks, extra }).map((a) => defined(a) as unknown as Inline),
);
let nextId = 0;
const block: fc.Arbitrary<Block> = fc.letrec((tie) => ({
  block: fc.record({ type: name, attrs, extra, content: fc.option(fc.array(inline, { maxLength: 4 }), { nil: undefined }), children: fc.option(fc.array(tie("block") as fc.Arbitrary<Block>, { maxLength: 2 }), { nil: undefined }) }, { requiredKeys: ["type"] }).map((b) => {
    const out: Record<string, unknown> = { id: `b${nextId++}`, type: b.type };
    for (const key of ["attrs", "extra", "content", "children"] as const) if (b[key] !== undefined) out[key] = b[key];
    return out as unknown as Block;
  }),
})).block;

/** Everything a block tree says, in a form normalization must keep: per character its marks, atoms with their attrs, block types and non-empty attrs. */
function meaning(blocks: readonly Block[]): unknown[] {
  const out: unknown[] = [];
  const entries = (value: object | undefined) => Object.entries(value ?? {}).sort();
  const markKey = (list: readonly Mark[] | undefined) => (list ?? []).map((m) => JSON.stringify([m.type, entries(m.attrs), entries(m.extra)])).sort().filter((k, i, all) => all.indexOf(k) === i);
  for (const b of blocks) {
    out.push(["block", b.id, b.type, entries(b.attrs), entries(b.extra)]);
    for (const i of b.content ?? []) {
      if ("text" in i) for (const ch of i.text) out.push(["char", ch, markKey(i.marks), entries(i.extra)]);
      else out.push(["atom", i.type, entries(i.attrs), markKey(i.marks), entries(i.extra)]);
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

  it("createState keeps it too, or refuses the doc with a schema error", () => {
    fc.assert(
      fc.property(fc.array(block, { minLength: 1, maxLength: 4 }), (blocks) => {
        let state: EditorState;
        try {
          state = createState({ doc: { blocks } });
        } catch (error) {
          // Known types used wrongly (a paragraph with children, say) are still errors.
          expect((error as { code?: string }).code).toBe("schema_violation");
          return;
        }
        expect(meaning(state.doc.blocks)).toEqual(meaning(blocks));
      }),
      { numRuns: propertyRuns() },
    );
  });

  it("local edits around unknown blocks and marks never change them", () => {
    const ann: Actor = { kind: "user", id: "ann" };
    const unknownBlock = (id: string): Block => ({ id, type: "callout_v9", attrs: { tone: "warn" }, extra: { v: 9 }, children: [{ id: `${id}p`, type: "paragraph", content: [{ text: "keep" }] }] });
    const glow = { type: "glow", attrs: { size: 2 }, extra: { k: 1 } };
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.integer({ min: 0, max: 5 }), fc.nat(), fc.nat(), fc.nat()), { minLength: 1, maxLength: 25 }), (steps) => {
        let state = createState({
          doc: {
            blocks: [
              { id: "a", type: "paragraph", content: [{ text: "abc", marks: [glow] }, { text: "def" }] },
              unknownBlock("u1"),
              { id: "b", type: "paragraph", content: [{ text: "ghi" }] },
              unknownBlock("u2"),
            ],
          },
        });
        steps.forEach(([kind, x, y, z], i) => {
          const known = state.doc.blocks.filter((b) => b.type === "paragraph");
          const target = known[x % known.length]!;
          const length = (target.content ?? []).reduce((n, inline) => n + ("text" in inline ? inline.text.length : 1), 0);
          const offset = y % (length + 1);
          const other = state.doc.blocks[z % state.doc.blocks.length]!;
          const ops: Operation[] = [
            [{ type: "insert_inline", blockId: target.id, offset, inlines: [{ text: "x" }] }],
            [{ type: "remove_inline", blockId: target.id, offset, length: Math.min(1 + (z % 3), length - offset) }],
            [{ type: "split_block", blockId: target.id, offset, newBlockId: `n${i}` }],
            [{ type: "merge_block", blockId: other.id, intoBlockId: target.id }],
            [{ type: "add_mark", blockId: target.id, from: 0, to: offset, mark: { type: "bold" } }],
            [{ type: "move_block", blockId: other.id, parentId: null, index: y % state.doc.blocks.length }],
          ][kind]! as Operation[];
          const result = applyTransaction(state, { ops, actor: ann });
          if (result.ok) state = result.value.state;
        });
        // Unknown blocks are exactly as they were, and every unknown mark left still has its attrs and extra.
        for (const id of ["u1", "u2"]) expect(state.doc.blocks.find((b) => b.id === id)).toEqual(unknownBlock(id));
        for (const b of state.doc.blocks) for (const inline of b.content ?? []) for (const m of inline.marks ?? []) if (m.type === "glow") expect(m).toEqual(glow);
        expect(() => createState({ doc: JSON.parse(JSON.stringify(state.doc)) })).not.toThrow();
      }),
      { numRuns: propertyRuns() },
    );
  });
});
