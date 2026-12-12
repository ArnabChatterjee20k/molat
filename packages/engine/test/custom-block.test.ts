import { describe, expect, it } from "vitest";
import { createEditor, defaultSchemaSpec, defineBlock, fail, isCustomElementName, ok, schemaWithBlocks } from "../src/index.ts";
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
    ];
    bad.forEach((menu, index) => {
      expect(codeOf(() => defineBlock({ ...counterInput, menu: menu as never })), `bad menu #${index}`).toBe("invalid_block_definition");
    });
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

  it("refuses them when a document loads", () => {
    for (const attrs of hostile) {
      expect(codeOf(() => editorWith({ blocks: [counterBlock("c", attrs)] })), JSON.stringify(attrs)).toMatch(/schema_violation|too_deep/);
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

describe("a client without the definition", () => {
  // Until #85 lands (unknown blocks kept as read-only placeholders), the engine refuses such a
  // document with a coded error that names the type. It never loads it with the block dropped.
  it("refuses the document instead of dropping the block", () => {
    let error: { code?: string; details?: { type?: string } } | undefined;
    try {
      createEditor({ doc: { blocks: [paragraph("p"), counterBlock("c")] } });
    } catch (caught) {
      error = caught as typeof error;
    }
    expect(error?.code).toBe("schema_violation");
    expect(error?.details?.type).toBe("counter");
  });
});
