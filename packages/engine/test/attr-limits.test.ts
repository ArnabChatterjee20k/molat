import { describe, expect, it } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { applyTransaction, attrLimits, createSchema, createState, defaultSchemaSpec, findAttrsProblem, MAX_ATTR_NESTING, MAX_ATTR_VALUES } from "../src/index.ts";
import type { Actor, Attrs, EditorState, JsonValue, Operation } from "../src/index.ts";

// Attrs past the limits @molat/sync applies to peers' values (#131) are refused by the engine
// itself, so the writer's editor never keeps an attr that its Y.Doc and every peer have dropped.

const user: Actor = { kind: "user", id: "ann" };

// JSON attrs that take any value, on a block, a mark and an atom.
const schema = createSchema({
  ...defaultSchemaSpec,
  blocks: { ...defaultSchemaSpec.blocks, paragraph: { ...defaultSchemaSpec.blocks.paragraph!, attrs: { meta: { default: null }, more: { default: null } } } },
  marks: { ...defaultSchemaSpec.marks, highlight: { attrs: { color: { default: null } } } },
  atoms: { ...defaultSchemaSpec.atoms, mention: { attrs: { id: { default: null }, label: { default: null } } } },
});

const fresh = (): EditorState => createState({ schema, doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "hello" }] }] } });

/** The error code a transaction fails with, or "accepted". */
function outcome(ops: Operation[], state = fresh()): string {
  const result = applyTransaction(state, { ops, actor: user });
  return result.ok ? "accepted" : result.error.code;
}

const setMeta = (meta: unknown, more?: unknown): Operation[] => [{ type: "set_block", blockId: "p", attrs: (more === undefined ? { meta } : { meta, more }) as Attrs }];

/** `levels` nested arrays and objects around a string: the outermost is at depth 1. */
function nested(levels: number): JsonValue {
  let value: JsonValue = "x";
  for (let i = 0; i < levels; i++) value = i % 2 ? [value] : { v: value };
  return value;
}

/** An array whose values, with the array itself, number `count`. */
const values = (count: number): JsonValue => Array.from({ length: count - 1 }, () => 0);

describe("attr limits shared with sync", () => {
  it("exports the limits sync checks peers against", () => {
    expect(attrLimits).toEqual({ depth: 64, nodes: 10_000 });
    expect(attrLimits.depth).toBe(MAX_ATTR_NESTING);
    expect(attrLimits.nodes).toBe(MAX_ATTR_VALUES);
  });

  it("depth: 64 levels are kept, 65 are refused with too_deep", () => {
    expect(outcome(setMeta(nested(MAX_ATTR_NESTING)))).toBe("accepted");
    expect(outcome(setMeta(nested(MAX_ATTR_NESTING + 1)))).toBe("too_deep");
  });

  it("value count: 10,000 values in one attrs object are kept, 10,001 are refused with too_large", () => {
    expect(outcome(setMeta(values(MAX_ATTR_VALUES)))).toBe("accepted");
    expect(outcome(setMeta(values(MAX_ATTR_VALUES + 1)))).toBe("too_large");
    // Counted over all attrs together, as sync does.
    expect(outcome(setMeta(values(5_000), values(5_000)))).toBe("accepted");
    expect(outcome(setMeta(values(5_000), values(5_001)))).toBe("too_large");
    // Object keys count as values the same way.
    const wide: Record<string, number> = {};
    for (let i = 0; i < MAX_ATTR_VALUES; i++) wide[`k${i}`] = i;
    expect(outcome(setMeta(wide))).toBe("too_large");
  });

  it("non-finite numbers, undefined inside a value and class instances are refused", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, [Number.NEGATIVE_INFINITY], { a: Number.NaN }, [1, undefined], { a: undefined }, new Date(0), new Map(), [, 1], 10n, () => 1]) {
      expect(outcome(setMeta(bad))).toBe("schema_violation");
    }
    // An attr whose own value is undefined is absent, as sync reads it.
    expect(findAttrsProblem({ meta: undefined })).toBeNull();
    // A finite number, null, nested plain JSON and a null-prototype object are fine.
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    expect(outcome(setMeta({ n: -1.5, z: null, list: [true, "s", { bare }] }))).toBe("accepted");
  });

  it("mark and atom attrs are checked the same way", () => {
    const mark = (color: unknown): Operation[] => [{ type: "add_mark", blockId: "p", from: 0, to: 2, mark: { type: "highlight", attrs: { color } as Attrs } }];
    expect(outcome(mark("red"))).toBe("accepted");
    expect(outcome(mark(Number.POSITIVE_INFINITY))).toBe("schema_violation");
    expect(outcome(mark(nested(MAX_ATTR_NESTING + 1)))).toBe("too_deep");
    expect(outcome(mark(values(MAX_ATTR_VALUES + 1)))).toBe("too_large");
    const atom = (id: unknown, label: unknown): Operation[] => [{ type: "insert_inline", blockId: "p", offset: 1, inlines: [{ type: "mention", attrs: { id, label } as Attrs }] }];
    expect(outcome(atom("u1", "Ann"))).toBe("accepted");
    expect(outcome(atom(Number.NaN, "Ann"))).toBe("schema_violation");
    expect(outcome(atom(values(5_000), values(5_001)))).toBe("too_large");
  });

  it("a stored document past the limits does not load", () => {
    const load = (meta: unknown) => () => createState({ schema, doc: { blocks: [{ id: "p", type: "paragraph", attrs: { meta } as Attrs, content: [{ text: "x" }] }] } });
    expect(load(nested(MAX_ATTR_NESTING))).not.toThrow();
    expect(load(values(MAX_ATTR_VALUES + 1))).toThrow(expect.objectContaining({ code: "too_large" }));
    expect(load(Number.NaN)).toThrow(expect.objectContaining({ code: "schema_violation" }));
  });

  it("hostile attrs are refused in bounded time: huge, cyclic and deep values", () => {
    const huge = Array.from({ length: 300_000 }, (_, i) => i);
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic["self"] = cyclic;
    const deep = nested(100_000);
    for (const [meta, code] of [[huge, "too_large"], [cyclic, "too_deep"], [deep, "too_deep"]] as const) {
      const state = fresh();
      outcome(setMeta(meta), state); // warm-up
      const { ms, value } = timeFastest(() => outcome(setMeta(meta), state));
      expect(value).toBe(code);
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });
});
