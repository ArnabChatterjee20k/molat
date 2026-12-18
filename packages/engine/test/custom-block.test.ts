import { describe, expect, it } from "vitest";
import * as engine from "../src/index.ts";
import { createEditor, defaultSchemaSpec, defineBlock, fail, isCustomElementName, ok, schemaWithBlocks, textFormOf } from "../src/index.ts";
import type { Attrs, Block, BlockDefinitionInput, Doc, Editor } from "../src/index.ts";

// A small custom block: a counter with a label. Every attr checks its own type and size.
const counterInput: BlockDefinitionInput = {
  type: "counter",
  spec: {
    kind: "atom",
    attrs: {
      count: { default: 0, validate: (value) => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 1_000_000 },
      label: { default: null, validate: (value) => value === null || (typeof value === "string" && value.length <= 100) },
    },
  },
  element: "my-counter",
  toMarkdown: (block) => `[[counter ${Number(block.attrs?.count ?? 0)}]]`,
  fromMarkdown: (line) => {
    const match = /^\[\[counter (\d{1,7})\]\]$/.exec(line);
    return match ? { count: Number(match[1]) } : null;
  },
  commands: {
    insertCounter: (context, args) => {
      const count = args.count ?? 0;
      if (!Number.isInteger(count)) return fail("invalid_arguments", "insertCounter: count must be an integer.", "Pass { count: 3 }.");
      const id = context.createBlockId();
      return ok({ ops: [{ type: "insert_block", parentId: null, index: context.doc.blocks.length, block: { id, type: "counter", attrs: { count: count as number } } }], selectionAfter: { kind: "blocks", blockIds: [id] } });
    },
    explode: () => {
      throw new Error("boom");
    },
    empty: () => ok(undefined as never),
    notOps: () => ok({ ops: "x" } as never),
  },
};
const counter = defineBlock(counterInput);

const paragraph = (id: string, text = ""): Block => ({ id, type: "paragraph", content: text ? [{ text }] : [] });
const counterBlock = (id: string, attrs: Attrs = { count: 1 }): Block => ({ id, type: "counter", attrs });

function editorWith(doc: Doc): Editor {
  return createEditor({ blocks: [counter], doc, actor: { kind: "user", id: "u" } });
}

function codeOf(run: () => unknown): string | undefined {
  try {
    run();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe("defineBlock", () => {
  it("refuses names that are not block type names, and built-in types", () => {
    for (const type of ["", "Chart", "my-chart", "1chart", "a".repeat(65), "__proto__", "paragraph", "image", "mention"]) {
      expect(codeOf(() => defineBlock({ ...counterInput, type })), type).toBe("invalid_block_definition");
    }
  });

  it("refuses attrs without a validate, and defaults that fail their own validate", () => {
    expect(codeOf(() => defineBlock({ type: "x", spec: { kind: "atom", attrs: { a: { default: 1 } } } }))).toBe("invalid_block_definition");
    expect(codeOf(() => defineBlock({ type: "x", spec: { kind: "atom", attrs: { a: { default: "no", validate: (v) => typeof v === "number" } } } }))).toBe("invalid_block_definition");
  });

  it("refuses an attr named __proto__ instead of dropping it", () => {
    const attrs = JSON.parse('{"__proto__": {}}') as Record<string, { validate?: (value: unknown) => boolean }>;
    attrs["__proto__"]!.validate = () => true;
    expect(codeOf(() => defineBlock({ type: "x", spec: { kind: "atom", attrs: attrs as never } }))).toBe("invalid_block_definition");
  });

  it("accepts only valid custom element names", () => {
    for (const name of ["my-chart", "x-y", "a-", "chart-2.0_b"]) expect(isCustomElementName(name), name).toBe(true);
    for (const name of ["chart", "My-chart", "-chart", "1-chart", "div", "font-face", "annotation-xml", "my chart", "my-<b>", "script", "x-é"]) {
      expect(isCustomElementName(name), name).toBe(false);
      expect(codeOf(() => defineBlock({ ...counterInput, element: name })), name).toBe("invalid_block_definition");
    }
  });

  it("refuses bad command names and a command that clashes with a built-in or another block", () => {
    expect(codeOf(() => defineBlock({ ...counterInput, commands: { "insert-counter": () => ok({ ops: [] }) } }))).toBe("invalid_block_definition");
    const clash = defineBlock({ type: "other", spec: { kind: "atom" }, commands: { insertText: () => ok({ ops: [] }) } });
    expect(codeOf(() => createEditor({ blocks: [clash] }))).toBe("invalid_block_definition");
    const twin = defineBlock({ type: "twin", spec: { kind: "atom" }, commands: { insertCounter: () => ok({ ops: [] }) } });
    expect(codeOf(() => createEditor({ blocks: [counter, twin] }))).toBe("invalid_block_definition");
    expect(codeOf(() => createEditor({ blocks: [counter, counter] }))).toBe("invalid_block_definition");
  });

  it("checks a menu entry and fills in its icon", () => {
    const entry = defineBlock({ ...counterInput, menu: { label: "Counter", command: "insertCounter", args: { count: 1 } } }).menu!;
    expect(entry).toEqual({ label: "Counter", keywords: [], icon: "C", command: "insertCounter", args: { count: 1 } });
    expect(Object.isFrozen(entry)).toBe(true);
    expect(defineBlock({ ...counterInput, menu: { label: "Rule", command: "selectAll" } }).menu!.command).toBe("selectAll");
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const bad: unknown[] = [
      null,
      { command: "insertCounter" },
      { label: "  ", command: "insertCounter" },
      { label: "x".repeat(81), command: "insertCounter" },
      { label: "C", command: "nope" },
      { label: "C", command: "constructor" },
      { label: "C", command: "insertCounter", keywords: "count" },
      { label: "C", command: "insertCounter", keywords: Array.from({ length: 21 }, (_, i) => `k${i}`) },
      { label: "C", command: "insertCounter", keywords: [""] },
      { label: "C", command: "insertCounter", icon: "toolong" },
      { label: "C", command: "insertCounter", args: [1] },
      { label: "C", command: "insertCounter", args: cyclic },
      { label: "C", command: "insertCounter", args: { count: Number.NaN } },
      { label: "C", command: "insertCounter", args: { when: new Date(0) } },
      { label: "C", command: "insertCounter", args: { lookup: new Map() } },
      { label: "C", command: "insertCounter", keywords: ["count,tally"] },
    ];
    bad.forEach((menu, index) => {
      expect(codeOf(() => defineBlock({ ...counterInput, menu: menu as never })), `bad menu #${index}`).toBe("invalid_block_definition");
    });
  });

  it("checks a menu entry's input, which names the argument the slash menu asks for", () => {
    const menu = { label: "Counter", command: "insertCounter", input: { name: "count", label: "How many?" } };
    const entry = defineBlock({ ...counterInput, menu }).menu!;
    expect(entry.input).toEqual({ name: "count", label: "How many?" });
    expect(Object.isFrozen(entry.input)).toBe(true);
    const bad: unknown[] = [
      null,
      "count",
      { label: "How many?" },
      { name: "", label: "How many?" },
      { name: "__proto__", label: "How many?" },
      { name: "two words", label: "How many?" },
      { name: "x".repeat(65), label: "How many?" },
      { name: "count", label: " " },
      { name: "count", label: "x".repeat(81) },
      { name: "count", label: "How many?", isAddress: "yes" },
    ];
    bad.forEach((input, index) => {
      expect(codeOf(() => defineBlock({ ...counterInput, menu: { ...menu, input: input as never } })), `bad input #${index}`).toBe("invalid_block_definition");
    });
    // An input marked as a web address keeps the mark; an unmarked one carries none.
    const address = defineBlock({ ...counterInput, menu: { ...menu, input: { name: "href", label: "Paste a link", isAddress: true } } }).menu!;
    expect(address.input).toEqual({ name: "href", label: "Paste a link", isAddress: true });
    expect(entry.input).not.toHaveProperty("isAddress");
    // The input fills its argument, so args can't set it too.
    expect(codeOf(() => defineBlock({ ...counterInput, menu: { ...menu, args: { count: 1 } } }))).toBe("invalid_block_definition");
  });

  it("allows the block wherever a paragraph goes, but not as a list's direct child", () => {
    const spec = schemaWithBlocks(defaultSchemaSpec, [counter]);
    expect(spec.topLevel).toContain("counter");
    expect(spec.blocks.blockquote!.children).toContain("counter");
    expect(spec.blocks.list_item!.children).toContain("counter");
    expect(spec.blocks.bullet_list!.children).toEqual(["list_item"]);
  });
});

describe("a custom block in the editor", () => {
  it("inserts through its command, edits attrs, and undoes and redoes each step", () => {
    const editor = editorWith({ blocks: [paragraph("p")] });
    expect(editor.run("insertCounter", { count: 2 })).toEqual({ ok: true, value: undefined });
    const inserted = editor.doc.blocks[1]!;
    expect(inserted).toMatchObject({ type: "counter", attrs: { count: 2 } });
    expect(editor.selection).toEqual({ kind: "blocks", blockIds: [inserted.id] });

    const changed = editor.apply({ ops: [{ type: "set_block", blockId: inserted.id, attrs: { count: 3, label: "hits" } }], actor: editor.actor });
    expect(changed.ok).toBe(true);
    expect(editor.doc.blocks[1]!.attrs).toEqual({ count: 3, label: "hits" });

    editor.run("undo");
    expect(editor.doc.blocks[1]!.attrs).toEqual({ count: 2 });
    editor.run("undo");
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph"]);
    editor.run("redo");
    editor.run("redo");
    expect(editor.doc.blocks[1]!.attrs).toEqual({ count: 3, label: "hits" });
  });

  it("checks a command with can() without changing the document or history", () => {
    const editor = editorWith({ blocks: [paragraph("p")] });
    expect(editor.can("insertCounter", { count: 1 })).toBe(true);
    expect(editor.can("insertCounter", { count: "lots" })).toBe(false);
    expect(editor.doc.blocks).toHaveLength(1);
    expect(editor.can("undo")).toBe(false);
  });

  it("reports bad args, a throwing command and an invalid result as failures, never throws", () => {
    const editor = editorWith({ blocks: [paragraph("p")] });
    expect(editor.run("insertCounter", { count: 1.5 })).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(editor.run("explode")).toMatchObject({ ok: false, error: { code: "command_failed" } });
    expect(editor.run("empty")).toMatchObject({ ok: false, error: { code: "command_failed" } });
    expect(editor.can("empty")).toBe(false);
    expect(editor.run("notOps")).toMatchObject({ ok: false, error: { code: "invalid_transaction" } });
    // The command builds attrs the spec refuses: the engine refuses the transaction.
    expect(editor.run("insertCounter", { count: -1 })).toMatchObject({ ok: false, error: { code: "schema_violation" } });
    expect(editor.run("noSuchCommand")).toMatchObject({ ok: false, error: { code: "unknown_command" } });
    expect(editor.doc.blocks).toHaveLength(1);
  });

  it("keeps working with the built-in commands", () => {
    const editor = editorWith({ blocks: [paragraph("p", "ab"), counterBlock("c")] });
    expect(editor.run("selectAll").ok).toBe(true);
    expect(editor.run("deleteSelection").ok).toBe(true);
    editor.run("undo");
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph", "counter"]);
  });
});

describe("hostile attrs on a custom block", () => {
  const hostile: Attrs[] = [
    { count: "1" },
    { count: 1e300 },
    { count: 1, label: "x".repeat(101) },
    { count: 1, extra: true },
    JSON.parse('{"count":1,"__proto__":{"polluted":true}}') as Attrs,
    { count: 1, constructor: 1 },
    { count: [[[[1]]]] as unknown as number },
  ];

  it("refuses them when a document loads, or (unknown attr names, after #136) keeps them unchanged and reports them", () => {
    for (const attrs of hostile) {
      expectRefusedOrKeptAsUnknown(() => editorWith({ blocks: [counterBlock("c", attrs)] }), counterBlock("c", attrs), JSON.stringify(attrs));
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("refuses them in a transaction, leaving the document as it was", () => {
    const editor = editorWith({ blocks: [counterBlock("c")] });
    for (const attrs of hostile) {
      const result = editor.apply({ ops: [{ type: "set_block", blockId: "c", attrs }], actor: editor.actor });
      expect(result.ok, JSON.stringify(attrs)).toBe(false);
    }
    expect(editor.doc.blocks[0]!.attrs).toEqual({ count: 1 });
  });

  it("treats a validate that throws as a refusal", () => {
    const fragile = defineBlock({ type: "fragile", spec: { kind: "atom", attrs: { v: { validate: (value) => (value as unknown as { a: { b: number } }).a.b > 0 } } } });
    const editor = createEditor({ blocks: [fragile] });
    const result = editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: "f", type: "fragile", attrs: { v: 1 } } }], actor: editor.actor });
    expect(result).toMatchObject({ ok: false, error: { code: "schema_violation" } });
  });
});

describe("values that aren't JSON", () => {
  const loose = defineBlock({ type: "loose", spec: { kind: "atom", attrs: { v: { default: null, validate: () => true } } }, commands: {
    put: (context, args) => ok({ ops: [{ type: "insert_block", parentId: null, index: 0, block: { id: context.createBlockId(), type: "loose", attrs: { v: args.v as never } } }] }),
  } });

  it("are refused before the author's validate sees them", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const v of [NaN, Infinity, -Infinity, undefined, new Date(0), new Map(), BigInt(1), Symbol("s"), () => 1, cyclic, [1, , 3], Object.create({ inherited: 1 })]) {
      expect(codeOf(() => createEditor({ blocks: [loose], doc: { blocks: [{ id: "l", type: "loose", attrs: { v: v as never } }] } })), String(typeof v)).toMatch(/^(schema_violation|too_deep)$/);
    }
    expect(codeOf(() => createEditor({ blocks: [loose], doc: { blocks: [{ id: "l", type: "loose", attrs: { v: { a: [1, "x", null, true] } } }] } }))).toBeUndefined();
  });

  it("from a command come back as a failure: nothing escapes run()", () => {
    const editor = createEditor({ blocks: [loose] });
    for (const v of [NaN, BigInt(7), new Map()]) {
      let result: unknown;
      expect(() => (result = editor.run("put", { v }))).not.toThrow();
      expect(result).toMatchObject({ ok: false });
    }
    expect(editor.doc.blocks.map((b) => b.type)).toEqual(["paragraph"]);
  });

  it("make a coded error, not a stray TypeError, in a built-in block's attrs", () => {
    const editor = createEditor({ doc: { blocks: [{ id: "h", type: "heading", attrs: { level: 1 }, content: [] }] } });
    const result = editor.apply({ ops: [{ type: "set_block", blockId: "h", attrs: { level: BigInt(2) as never } }], actor: editor.actor });
    expect(result).toMatchObject({ ok: false, error: { code: "schema_violation" } });
  });
});

describe("textFormOf", () => {
  const withOutput = (output: unknown) => defineBlock({ type: "t", spec: { kind: "atom" }, toInlines: () => output as never });
  const block: Block = { id: "t", type: "t" };

  it("returns well-formed inline content", () => {
    const inlines = [{ text: "a", marks: [{ type: "link", attrs: { href: "https://x" } }] }, { type: "hard_break" }];
    expect(textFormOf(withOutput(inlines), block)).toEqual(inlines);
  });

  it("treats bad output, a throw, or no toInlines as no text form", () => {
    const bad = [undefined, null, "text", [], [null], [1], [{}], [{ text: 1 }], [{ text: "x", marks: "bold" }], [{ text: "x", marks: [null] }], [{ text: "x", marks: [{ type: 1 }] }], [{ type: "a", attrs: "x" }], [[{ text: "x" }]]];
    for (const output of bad) expect(textFormOf(withOutput(output), block), JSON.stringify(output) ?? "undefined").toBeNull();
    expect(textFormOf(defineBlock({ type: "t", spec: { kind: "atom" }, toInlines: () => { throw new Error("bug"); } }), block)).toBeNull();
    expect(textFormOf(defineBlock({ type: "t", spec: { kind: "atom" } }), block)).toBeNull();
  });
});

describe("a client without the definition", () => {
  // Before #136 the engine refuses such a document with a coded error naming the type; with #136
  // it loads it, keeps the block unchanged (read-only) and lists it in findUnknownContent.
  // Either way the block is never dropped.
  it("refuses the document, or keeps the block unchanged and reports it", () => {
    const block = counterBlock("c");
    expectRefusedOrKeptAsUnknown(() => createEditor({ doc: { blocks: [paragraph("p"), block] } }), block, "unregistered counter", "counter");
  });
});

/**
 * A document holding `block` either fails to load with a coded error, or (once unknown content is
 * kept, #136) loads with the block exactly as it was and findUnknownContent reporting it.
 */
function expectRefusedOrKeptAsUnknown(load: () => Editor, block: Block, label: string, refusedType?: string): void {
  let editor: Editor | undefined;
  let error: { code?: string; details?: { type?: string } } | undefined;
  try {
    editor = load();
  } catch (caught) {
    error = caught as typeof error;
  }
  if (error) {
    expect(error.code, label).toMatch(/^(schema_violation|too_deep)$/);
    if (refusedType) expect(error.details?.type, label).toBe(refusedType);
    return;
  }
  const findUnknownContent = (engine as unknown as { findUnknownContent?: (doc: Doc, schema: unknown) => unknown[] }).findUnknownContent;
  expect(findUnknownContent, `${label}: loaded without a way to report unknown content`).toBeTypeOf("function");
  const kept = editor!.doc.blocks.find((candidate) => candidate.id === block.id);
  expect(kept, label).toEqual(block);
  expect(findUnknownContent!(editor!.doc, editor!.schema).length, label).toBeGreaterThan(0);
}
