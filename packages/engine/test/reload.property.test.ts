import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { applyTransaction, createSchema, createState, defaultSchemaSpec, MAX_ATTR_NESTING, MAX_BLOCK_DEPTH } from "../src/index.ts";
import type { Actor, Block, EditorState, JsonValue, Operation } from "../src/index.ts";

const user: Actor = { kind: "user", id: "ann" };

// A schema with JSON attrs that take any value: paragraphs, blockquotes, a mark and an atom.
const schema = createSchema({
  ...defaultSchemaSpec,
  blocks: {
    ...defaultSchemaSpec.blocks,
    paragraph: { ...defaultSchemaSpec.blocks.paragraph!, attrs: { meta: { default: null } } },
    blockquote: { ...defaultSchemaSpec.blocks.blockquote!, attrs: { meta: { default: null } } },
  },
  marks: { ...defaultSchemaSpec.marks, highlight: { attrs: { color: { default: null } } } },
  atoms: { ...defaultSchemaSpec.atoms, mention: { attrs: { id: { default: null }, label: { default: null } } } },
});

function nested(levels: number): JsonValue {
  let value: JsonValue = "x";
  for (let i = 0; i < levels; i++) value = i % 2 ? [value] : { v: value };
  return value;
}

function quotes(depth: number, prefix: string): Block {
  let block: Block = { id: `${prefix}p`, type: "paragraph", content: [{ text: "ab" }] };
  for (let i = 0; i < depth; i++) block = { id: `${prefix}q${i}`, type: "blockquote", children: [block] };
  return block;
}

const paragraphs = (state: EditorState): string[] => {
  const out: string[] = [];
  const stack = [...state.doc.blocks];
  while (stack.length) {
    const block = stack.pop()!;
    if (block.type === "paragraph") out.push(block.id);
    stack.push(...(block.children ?? []));
  }
  return out;
};

describe("documents that operations build", () => {
  it("reload: a paragraph under 90 quotes with a 120-level attr is refused, not stored", () => {
    let state = createState({ schema, doc: { blocks: [quotes(90, "a")] } });
    const result = applyTransaction(state, { ops: [{ type: "set_block", blockId: "ap", attrs: { meta: nested(120) } }], actor: user });
    expect(result.ok ? "accepted" : result.error.code).toBe("too_deep");
    // At the limit it is accepted, and the document reloads.
    state = must(applyTransaction(state, { ops: [{ type: "set_block", blockId: "ap", attrs: { meta: nested(MAX_ATTR_NESTING) } }], actor: user }));
    expect(() => createState({ schema, doc: state.doc })).not.toThrow();
  });

  it("any state applyTransaction reaches reloads with createState", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ kind: fc.integer({ min: 0, max: 4 }), depth: fc.integer({ min: 0, max: MAX_BLOCK_DEPTH + 5 }), levels: fc.integer({ min: 0, max: MAX_ATTR_NESTING + 10 }), pick: fc.nat() }), { minLength: 1, maxLength: 8 }),
        (steps) => {
          let state = createState({ schema, doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "abc" }] }] } });
          steps.forEach((step, i) => {
            const ids = paragraphs(state);
            const target = ids[step.pick % ids.length]!;
            const value = nested(step.levels);
            const ops: Operation[] =
              step.kind === 0
                ? [{ type: "insert_block", parentId: null, index: 0, block: quotes(step.depth, `s${i}`) }]
                : step.kind === 1
                  ? [{ type: "set_block", blockId: target, attrs: { meta: value } }]
                  : step.kind === 2
                    ? [{ type: "add_mark", blockId: target, from: 0, to: 1, mark: { type: "highlight", attrs: { color: value } } }]
                    : step.kind === 3
                      ? [{ type: "insert_inline", blockId: target, offset: 0, inlines: [{ type: "mention", attrs: { id: value, label: value }, marks: [{ type: "highlight", attrs: { color: value } }] }] }]
                      : [{ type: "move_block", blockId: state.doc.blocks[0]!.id, parentId: null, index: state.doc.blocks.length - 1 }];
            const result = applyTransaction(state, { ops, actor: user });
            if (result.ok) state = result.value.state;
            else expect(["too_deep", "schema_violation"]).toContain(result.error.code);
            expect(() => createState({ schema, doc: JSON.parse(JSON.stringify(state.doc)) })).not.toThrow();
          });
        },
      ),
      { numRuns: propertyRuns() },
    );
  });
});

function must(result: ReturnType<typeof applyTransaction>): EditorState {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value.state;
}

describe("fields the model doesn't have", () => {
  it("are dropped from inserted inlines and marks, so they can't make a stored doc too deep", () => {
    const state = createState({ schema, doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "a" }] }] } });
    const junk = nested(200);
    const inline = { text: "b", junk, marks: [{ type: "bold", junk }] } as unknown as { text: string };
    const after = must(applyTransaction(state, { ops: [{ type: "insert_inline", blockId: "p", offset: 0, inlines: [inline] }], actor: user }));
    expect(after.doc.blocks[0]!.content).toEqual([{ text: "b", marks: [{ type: "bold" }] }, { text: "a" }]);
    expect(() => createState({ schema, doc: after.doc })).not.toThrow();
  });
});
