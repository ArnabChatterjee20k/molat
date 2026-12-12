import { describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { applyOperation, applyTransaction, createState, defaultSchema, normalizeDoc, validateDoc } from "../src/index.ts";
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
      const code = codeOf(() => createState({ doc: { blocks: [{ id: "h", type: "heading", attrs, content: [] }] } }));
      expect(code, name).toBe("schema_violation");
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

  it("refuses link targets and image sources that are unsafe to render", () => {
    expect(codeOf(() => createState({ doc: withLink({ href: "javascript:alert(1)" }) }))).toBe("schema_violation");
    expect(codeOf(() => createState({ doc: withLink({ href: "java\nscript:alert(1)" }) }))).toBe("schema_violation");
    expect(codeOf(() => createState({ doc: withImage("data:image/svg+xml;base64,PHN2Zz4=") }))).toBe("schema_violation");
    expect(() => createState({ doc: withImage("https://example.com/a.png") })).not.toThrow();
  });

  it("refuses an agent op that sets an unsafe link", () => {
    const state = createState({ doc: { blocks: [{ id: "p", type: "paragraph", content: [{ text: "ab" }] }] } });
    const result = applyTransaction(state, { ops: [{ type: "add_mark", blockId: "p", from: 0, to: 1, mark: { type: "link", attrs: { href: "javascript:alert(1)" } } }], actor: user });
    expect(!result.ok && result.error.code).toBe("schema_violation");
  });
});
