import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { applyOperation, applyTransaction, createEditor, createState, defaultSchema, findUnknownContent, normalizeDoc, validateDoc } from "../src/index.ts";
import type { Block, Doc, EditorState, Operation } from "../src/index.ts";

// Docs and ops can come from agents, storage or JSON over the wire. Hostile shapes must fail with
// the engine's own coded errors, in linear time, never with a stack overflow or a stray TypeError.

const user = { kind: "user", id: "u" } as const;

/** Blockquotes nested `depth` levels deep, built without recursion. */
function nestedQuotes(depth: number, prefix = "q"): Block {
  let block: Block = { id: `${prefix}leaf`, type: "paragraph", content: [{ text: "x" }] };
  for (let i = 0; i < depth; i++) block = { id: `${prefix}${i}`, type: "blockquote", children: [block] };
  return block;
}

/** A JSON value nested `depth` arrays deep. */
function nestedArrays(depth: number): unknown {
  let value: unknown = 1;
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

function timed<T>(run: () => T): { value: T; ms: number } {
  run(); // warm-up
  const start = performance.now();
  const value = run();
  return { value, ms: performance.now() - start };
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("untrusted documents", () => {
  it("refuses a document nested 100,000 levels deep with too_deep, within the time budget", () => {
    const doc: Doc = { blocks: [nestedQuotes(100_000)] };
    const { value, ms } = timed(() => codeOf(() => createState({ doc })));
    expect(value).toBe("too_deep");
    expect(ms).toBeLessThan(timeBudgetMs());
    const valid = validateDoc(doc, defaultSchema);
    expect(!valid.ok && valid.error.code).toBe("too_deep");
    expect(codeOf(() => normalizeDoc(doc))).toBe("too_deep");
  });

  it("refuses attrs nested 100,000 levels deep", () => {
    const doc = { blocks: [{ id: "p", type: "paragraph", attrs: { deep: nestedArrays(100_000) }, content: [] }] } as unknown as Doc;
    expect(codeOf(() => createState({ doc }))).toBe("too_deep");
  });

  it("accepts lists nested as deep as people write them", () => {
    expect(() => createState({ doc: { blocks: [nestedQuotes(50)] } })).not.toThrow();
  });

  it("treats attr names like constructor as unknown, not as built-ins", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const attrs = JSON.parse(`{"level": 1, "${name}": 1}`);
      // Kept as data the schema doesn't know (never resolved to a built-in spec), and reported.
      const state = createState({ doc: { blocks: [{ id: "h", type: "heading", attrs, content: [] }] } });
      expect(Object.getOwnPropertyDescriptor(state.doc.blocks[0]!.attrs, name)?.value, name).toBe(1);
      expect(findUnknownContent(state.doc, defaultSchema), name).toEqual([{ kind: "attr", name, blockId: "h", owner: "heading" }]);
    }
  });
});

describe("untrusted operations", () => {
  const base = (): EditorState => createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "ab" }] }] } });

  it("refuses an op nested 100,000 levels deep, within the time budget", () => {
    const op = { type: "insert_block", parentId: null, index: 0, block: nestedQuotes(100_000) } as Operation;
    const { value, ms } = timed(() => applyOperation(base().doc, op, defaultSchema));
    expect(!value.ok && value.error.code).toBe("too_deep");
    expect(ms).toBeLessThan(timeBudgetMs());
    const mark = { type: "add_mark", blockId: "p", from: 0, to: 1, mark: { type: "link", attrs: { href: "a", x: nestedArrays(100_000) } } } as unknown as Operation;
    const marked = applyOperation(base().doc, mark, defaultSchema);
    expect(!marked.ok && marked.error.code).toBe("too_deep");
  });

  it("stops a doc from growing deeper one valid insert at a time", () => {
    let state = base();
    let parent: string | null = null;
    let failure: string | undefined;
    for (let i = 0; i < 200 && !failure; i++) {
      const block: Block = { id: `q${i}`, type: "blockquote", children: [{ id: `p${i}`, type: "paragraph", content: [] }] };
      const result = applyTransaction(state, { ops: [{ type: "insert_block", parentId: parent, index: 0, block }], actor: user });
      if (result.ok) {
        state = result.value.state;
        parent = block.id;
      } else failure = result.error.code;
    }
    expect(failure).toBe("too_deep");
    // The doc stays usable: the whole tree can still be walked and validated.
    expect(validateDoc(state.doc, defaultSchema).ok).toBe(true);
  });

  it("refuses moving a deep subtree under a deep block", () => {
    const state = createState({ doc: { blocks: [nestedQuotes(60), { id: "other", type: "blockquote", children: [nestedQuotes(60, "r")] }] } });
    const moved = applyTransaction(state, { ops: [{ type: "move_block", blockId: "other", parentId: "q0", index: 0 }], actor: user });
    expect(!moved.ok && moved.error.code).toBe("too_deep");
  });

  it("a transaction of 20,000 ops on one block finishes within the time budget", () => {
    const ops: Operation[] = [];
    for (let i = 0; i < 20_000; i++) ops.push({ type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "x" }] });
    const { value, ms } = timed(() => applyTransaction(base(), { ops, actor: user }));
    expect(value.ok).toBe(true);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});

describe("links and images", () => {
  const withLink = (attrs: Record<string, unknown>) => ({ blocks: [{ id: "p", type: "paragraph", content: [{ text: "a", marks: [{ type: "link", attrs }] }] }] }) as unknown as Doc;
  const withImage = (src: string) => ({ blocks: [{ id: "i", type: "image", attrs: { src } }] }) as unknown as Doc;

  it("keeps a link title, as Markdown links have", () => {
    const state = createState({ doc: withLink({ href: "https://example.com", title: "Example" }) });
    expect(state.doc.blocks[0]!.content![0]).toEqual({ text: "a", marks: [{ type: "link", attrs: { href: "https://example.com", title: "Example" } }] });
  });

  it("keeps any link target and image source as data, for renderers to check", () => {
    // A document never fails to load, or loses a mark, over one URL (Word imports carry
    // data:image/x-emf and file: sources); isSafeLinkUrl and isSafeImageUrl guard rendering.
    for (const href of ["javascript:alert(1)", "ftp://example.com/a", "#section"]) {
      expect(createState({ doc: withLink({ href }) }).doc.blocks[0]!.content![0]).toEqual({ text: "a", marks: [{ type: "link", attrs: { href } }] });
    }
    for (const src of ["data:image/x-emf;base64,AAAA", "file:///C:/pic.png", "https://example.com/a.png"]) {
      expect(createState({ doc: withImage(src) }).doc.blocks[0]!.attrs).toEqual({ src });
    }
  });
});

describe("shared references and depth at load", () => {
  it("measures a tree whose children share references in bounded time", () => {
    let node: Record<string, unknown> = { id: "leaf", type: "paragraph", content: [] };
    for (let i = 0; i < 40; i++) node = { id: `q${i}`, type: "blockquote", children: [node, node] };
    const state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [] }] } });
    const { value, ms } = timed(() => applyTransaction(state, { ops: [{ type: "insert_block", parentId: null, index: 0, block: node as unknown as Block }], actor: user }));
    expect(value.ok).toBe(false);
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("finds the full depth of nesting reached through a shared reference", () => {
    // The shared object is walked first through a shallow path (150 levels below it: fine), then
    // reached again 150 levels deep, which puts its tail past the 256-level cap.
    let tail: unknown = { leaf: 1 };
    for (let i = 0; i < 150; i++) tail = { b: tail };
    const shared = { y: tail };
    let deep: unknown = shared;
    for (let i = 0; i < 150; i++) deep = { a: deep };
    const doc = { blocks: [{ id: "p", type: "paragraph", attrs: { d: deep, s: shared }, content: [] }] } as unknown as Doc;
    const result = validateDoc(doc, defaultSchema);
    expect(!result.ok && result.error.code).toBe("too_deep");
  });

  it("refuses to load blocks nested deeper than the operations allow", () => {
    const result = validateDoc({ blocks: [nestedQuotes(110)] }, defaultSchema);
    expect(!result.ok && result.error.code).toBe("too_deep");
    expect(validateDoc({ blocks: [nestedQuotes(90)] }, defaultSchema).ok).toBe(true);
  });
});

describe("one nesting check per load", () => {
  /** A document with a counter on a value inside a block's extra: every walk over the document reads it once. */
  const counted = () => {
    const reads = { count: 0 };
    const inner = {};
    Object.defineProperty(inner, "n", { enumerable: true, get: () => ++reads.count && 1 });
    const doc = { blocks: [{ id: "p", type: "paragraph", content: [{ text: "a" }], extra: { inner } }] } as unknown as Doc;
    return { doc, reads };
  };

  it("createState reads a document no more often than validateDoc does", () => {
    const validated = counted();
    expect(validateDoc(validated.doc, defaultSchema)).toEqual({ ok: true });
    const loaded = counted();
    createState({ doc: loaded.doc });
    expect(loaded.reads.count).toBe(validated.reads.count);
    const edited = counted();
    createEditor({ doc: edited.doc });
    expect(edited.reads.count).toBe(validated.reads.count);
  });
});

describe("sparse lists", () => {
  /** A list with `length` slots and only `first` (if given) present: what an in-process caller can pass, never JSON. */
  const sparse = (length: number, first?: unknown): unknown[] => {
    const list: unknown[] = first === undefined ? [] : [first];
    list.length = length;
    return list;
  };
  const longest = 2 ** 32 - 1;
  const docs: [string, (length: number) => unknown][] = [
    ["a content", (n) => ({ blocks: [{ id: "p", type: "paragraph", content: sparse(n, { text: "a" }) }] })],
    ["a children", (n) => ({ blocks: [{ id: "q", type: "blockquote", children: sparse(n, { id: "p", type: "paragraph", content: [] }) }] })],
    ["the top-level blocks", (n) => ({ blocks: sparse(n, { id: "p", type: "paragraph", content: [] }) })],
    ["a marks", (n) => ({ blocks: [{ id: "p", type: "paragraph", content: [{ text: "a", marks: sparse(n, { type: "bold" }) }] }] })],
    ["an attr value", (n) => ({ blocks: [{ id: "p", type: "callout_v9", attrs: { list: sparse(n, 1) }, content: [] }] })],
    ["a block's extra", (n) => ({ blocks: [{ id: "p", type: "paragraph", content: [], extra: { list: sparse(n, 1) } }] })],
  ];

  it.each(docs)("refuses a document with %s list of length 2^32-1 holding one item, with schema_violation, within the time budget", (_name, make) => {
    validateDoc(make(10) as Doc, defaultSchema); // warm-up
    codeOf(() => createState({ doc: make(10) as Doc }));
    const valid = timed(() => validateDoc(make(longest) as Doc, defaultSchema));
    expect(!valid.value.ok && valid.value.error.code).toBe("schema_violation");
    expect(valid.ms).toBeLessThan(timeBudgetMs());
    const loaded = timed(() => codeOf(() => createState({ doc: make(longest) as Doc })));
    expect(loaded.value).toBe("schema_violation");
    expect(loaded.ms).toBeLessThan(timeBudgetMs());
  });

  it("refuses an operation with a list of length 2^32-1 holding one item, with schema_violation, within the time budget", () => {
    const doc = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "ab" }] }] } }).doc;
    const ops = (n: number): Operation[] => [
      { type: "insert_block", parentId: null, index: 0, block: { id: "n", type: "paragraph", content: sparse(n, { text: "a" }) } } as unknown as Operation,
      { type: "insert_inline", blockId: "p", offset: 0, inlines: [{ text: "a", marks: sparse(n, { type: "bold" }) }] } as unknown as Operation,
    ];
    for (const op of ops(10)) applyOperation(doc, op, defaultSchema); // warm-up
    for (const op of ops(longest)) {
      const { value, ms } = timed(() => applyOperation(doc, op, defaultSchema));
      expect(!value.ok && value.error.code).toBe("schema_violation");
      expect(ms).toBeLessThan(timeBudgetMs());
    }
  });
});

describe("malformed inline content", () => {
  const paragraph = (content: unknown) => ({ blocks: [{ id: "p", type: "paragraph", content }] }) as unknown as Doc;
  const unknownBlock = (content: unknown) => ({ blocks: [{ id: "u", type: "callout_v9", content }] }) as unknown as Doc;

  it.each<[string, unknown]>([
    ["null", [null]],
    ["a string", ["a"]],
    ["an array", [[{ text: "a" }]]],
    ["a run whose text is a number", [{ text: 5 }]],
    ["an item with neither text nor type", [{ attrs: {} }]],
    ["an atom whose type is a number", [{ type: 5 }]],
    ["marks that are a string", [{ text: "a", marks: "b" }]],
    ["marks that are an object", [{ text: "a", marks: { type: "bold" } }]],
    ["a null mark", [{ text: "a", marks: [null] }]],
    ["a mark that is a string", [{ text: "a", marks: ["bold"] }]],
    ["a mark without a type", [{ text: "a", marks: [{}] }]],
    ["a mark whose type is a number", [{ text: "a", marks: [{ type: 3 }] }]],
    ["a hole", new Array(1)],
    ["a hole among the marks", [{ text: "a", marks: new Array(1) }]],
    // Class instances: refused whether or not normalization would have copied them (marks out of order).
    ["a class instance run", [new (class { text = "a"; })()]],
    ["a class instance run with marks out of order", [new (class { text = "a"; marks = [{ type: "italic" }, { type: "bold" }]; })()]],
    ["a class instance mark among marks out of order", [{ text: "a", marks: [{ type: "italic" }, new (class { type = "bold"; })()] }]],
  ])("refuses content with %s, with schema_violation", (_name, content) => {
    expect(codeOf(() => createState({ doc: paragraph(content) }))).toBe("schema_violation");
    expect(codeOf(() => createState({ doc: unknownBlock(content) }))).toBe("schema_violation");
    const valid = validateDoc(paragraph(content), defaultSchema);
    expect(!valid.ok && valid.error.code).toBe("schema_violation");
  });

  it("refuses 20,000 marked runs with a malformed mark at the very end, with schema_violation, within the time budget", () => {
    // Every run but the last passes, so both the normalization check and validateDoc scan everything.
    const content: unknown[] = Array.from({ length: 20_000 }, (_, i) => ({ text: "ab", marks: [{ type: i % 2 ? "bold" : "italic" }, { type: "unknown_mark", extra: { n: i } }] }));
    content.push({ text: "ab", marks: [{ type: "bold" }, { type: 5 }] });
    expect(JSON.stringify(content).length).toBeGreaterThan(300_000);
    codeOf(() => createState({ doc: paragraph(content) })); // warm-up
    const { value, ms } = timed(() => codeOf(() => createState({ doc: paragraph(content) })));
    expect(value).toBe("schema_violation");
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(codeOf(() => createState({ doc: unknownBlock(content) }))).toBe("schema_violation");
  });
});

describe("random JSON-like documents", () => {
  // Any JSON value, plus what an in-process caller can pass that JSON can't carry.
  const anyValue = fc.oneof(
    { weight: 4, arbitrary: fc.jsonValue({ maxDepth: 3 }) },
    { weight: 1, arbitrary: fc.constantFrom(undefined, Number.NaN, Number.POSITIVE_INFINITY, -0, [], {}, [null], [undefined], new Array(2), "constructor", "__proto__") },
  );
  /** Usually well formed, now and then anything at all, so most documents get far enough to test the next part. */
  const mostly = <T>(good: fc.Arbitrary<T>) => fc.oneof({ weight: 12, arbitrary: good }, { weight: 1, arbitrary: anyValue });
  const optional = <T>(value: fc.Arbitrary<T>) => fc.option(value, { nil: undefined, freq: 3 });
  const mark = mostly(
    fc.oneof(
      fc.record({ type: mostly(fc.constantFrom("bold", "italic", "code", "unknown_mark")), extra: optional(mostly(fc.constant({ note: "x" }))) }, { requiredKeys: ["type"] }),
      fc.record({ type: mostly(fc.constant("link")), attrs: mostly(fc.record({ href: mostly(fc.constant("https://a.test")) })) }),
    ),
  );
  const marks = optional(mostly(fc.array(mark, { maxLength: 3 })));
  const inline = mostly(
    fc.oneof(
      fc.record({ text: mostly(fc.string({ minLength: 1, maxLength: 3 })), marks, extra: optional(mostly(fc.constant({ note: "x" }))) }, { requiredKeys: ["text"] }),
      fc.record({ type: mostly(fc.constantFrom("hard_break", "unknown_atom")), attrs: optional(mostly(fc.constant({ note: "x" }))), marks }, { requiredKeys: ["type"] }),
    ),
  );
  const content = mostly(fc.array(inline, { maxLength: 4 }));
  const block = fc.letrec<{ block: unknown }>((tie) => ({
    block: mostly(
      fc.oneof(
        { depthSize: "small", withCrossShrink: true },
        fc.record({ id: mostly(fc.constant("new")), type: mostly(fc.constantFrom("paragraph", "callout_v9")), content, attrs: optional(mostly(fc.constant({ note: "x" }))) }, { requiredKeys: ["id", "type", "content"] }),
        fc.record({ id: mostly(fc.constant("new")), type: mostly(fc.constant("blockquote")), children: mostly(fc.array(tie("block"), { minLength: 1, maxLength: 3 })) }),
      ),
    ),
  })).block;
  /** Gives every block whose id is "new" an id of its own, so ids don't collide by accident. */
  const withIds = (value: unknown): unknown => {
    let next = 0;
    const stack = [value];
    while (stack.length > 0) {
      const item = stack.pop();
      if (item === null || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      if (record.id === "new") record.id = `b${next++}`;
      for (const child of Object.values(record)) stack.push(child);
    }
    return value;
  };
  const doc = mostly(fc.record({ blocks: mostly(fc.array(block, { minLength: 1, maxLength: 4 })) })).map(withIds);

  it("either load, as a valid document, or fail with the engine's own coded error", () => {
    fc.assert(
      fc.property(doc, (value) => {
        let loaded: Doc;
        try {
          loaded = createEditor({ doc: value as Doc }).doc;
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          expect(error).not.toBeInstanceOf(TypeError);
          expect(error).not.toBeInstanceOf(RangeError);
          expect(typeof (error as { code?: unknown }).code).toBe("string");
          return;
        }
        expect(validateDoc(loaded, defaultSchema)).toEqual({ ok: true });
      }),
      { numRuns: propertyRuns() },
    );
  });
});
