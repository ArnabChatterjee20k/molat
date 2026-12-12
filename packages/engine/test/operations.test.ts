import { describe, expect, it } from "vitest";
import { applyOperation, createBlockId, createSchema, defaultSchema, defaultSchemaSpec, invertOperation } from "../src/index.ts";
import type { Doc, Operation } from "../src/index.ts";
import { parse, render } from "./doc-text.ts";

function apply(doc: Doc, op: Operation, schema = defaultSchema) {
  const result = applyOperation(doc, op, schema);
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function undoOf(doc: Doc, op: Operation, schema = defaultSchema): Doc {
  const applied = apply(doc, op, schema);
  const inverse = invertOperation(applied.operation);
  if (!inverse.ok) throw new Error(inverse.error.message);
  let current = applied.doc;
  for (const step of inverse.value) current = apply(current, step, schema).doc;
  return current;
}

describe("add_mark", () => {
  it("fills previous with same-type spans (even identical ones) and conflicting marks, before the change", () => {
    const { doc } = parse('<p><b>ab</b>cd<sub>ef</sub><a href="x">gh</a></p>');
    const bold = apply(doc, { type: "add_mark", blockId: "b1", from: 0, to: 4, mark: { type: "bold" } });
    expect(bold.operation).toMatchObject({ previous: [{ from: 0, to: 2, mark: { type: "bold" } }] });
    const sup = apply(doc, { type: "add_mark", blockId: "b1", from: 0, to: 8, mark: { type: "superscript" } });
    expect(sup.operation).toMatchObject({ previous: [{ from: 4, to: 6, mark: { type: "subscript" } }] });
    expect(render(sup.doc)).toBe('<p><b><sup>ab</sup></b><sup>cdef</sup><a href="x"><sup>gh</sup></a></p>');
    const link = apply(doc, { type: "add_mark", blockId: "b1", from: 6, to: 8, mark: { type: "link", attrs: { href: "y" } } });
    expect(render(link.doc)).toBe('<p><b>ab</b>cd<sub>ef</sub><a href="y">gh</a></p>');
    expect(undoOf(doc, { type: "add_mark", blockId: "b1", from: 0, to: 8, mark: { type: "code" } })).toEqual(doc);
  });

  it("keeps marks of a type that allows overlap, and undo restores them", () => {
    const schema = createSchema({ ...defaultSchemaSpec, marks: { ...defaultSchemaSpec.marks, comment: { attrs: { id: { validate: (v) => typeof v === "string" } }, allowsOverlap: true } } });
    const { doc } = parse('<p><comment id="c1">abcd</comment></p>', schema);
    const added = apply(doc, { type: "add_mark", blockId: "b1", from: 1, to: 3, mark: { type: "comment", attrs: { id: "c2" } } }, schema);
    expect(render(added.doc)).toBe('<p><comment id="c1">a</comment><comment id="c1"><comment id="c2">bc</comment></comment><comment id="c1">d</comment></p>');
    const removed = apply(added.doc, { type: "remove_mark", blockId: "b1", from: 0, to: 4, markType: "comment", attrs: { id: "c1" } }, schema);
    expect(render(removed.doc)).toBe('<p>a<comment id="c2">bc</comment>d</p>');
    expect(undoOf(doc, { type: "add_mark", blockId: "b1", from: 1, to: 3, mark: { type: "comment", attrs: { id: "c2" } } }, schema)).toEqual(doc);
  });
});

describe("block operations", () => {
  const listDoc = () => parse("<p>a</p><ul><li><p>b</p></li><li><p>c</p></li></ul><p>d</p>").doc;

  it("move_block index counts the target after the block is taken out", () => {
    const doc = listDoc();
    const moved = apply(doc, { type: "move_block", blockId: "b1", parentId: null, index: 2 });
    expect(render(moved.doc)).toBe("<ul><li><p>b</p></li><li><p>c</p></li></ul><p>d</p><p>a</p>");
    expect(moved.operation).toMatchObject({ from: { parentId: null, index: 0 } });
    expect(undoOf(doc, { type: "move_block", blockId: "b3", parentId: "b5", index: 1 })).toEqual(doc);
  });

  it("merge_block fills removed and undo puts the block back where it was", () => {
    const doc = listDoc();
    const merged = apply(doc, { type: "merge_block", blockId: "b7", intoBlockId: "b4" });
    expect(render(merged.doc)).toBe("<p>a</p><ul><li><p>bd</p></li><li><p>c</p></li></ul>");
    expect(merged.operation).toMatchObject({ joinOffset: 1, removed: { parentId: null, index: 2, blockType: "paragraph" } });
    expect(undoOf(doc, { type: "merge_block", blockId: "b7", intoBlockId: "b4" })).toEqual(doc);
    const heading = parse("<h3>x</h3><p>y</p>").doc;
    expect(undoOf(heading, { type: "merge_block", blockId: "b1", intoBlockId: "b2" })).toEqual(heading);
  });

  it("set_block attrs replace all attrs", () => {
    const doc = parse("<ol start=3><li><p>a</p></li></ol>").doc;
    const set = apply(doc, { type: "set_block", blockId: "b1", attrs: {} });
    expect(render(set.doc)).toBe("<ol><li><p>a</p></li></ol>");
    expect(undoOf(doc, { type: "set_block", blockId: "b1", blockType: "bullet_list", attrs: {} })).toEqual(doc);
  });

  it("split_block takes newBlockType and newBlockAttrs", () => {
    const doc = parse("<h2>abcd</h2>").doc;
    const split = apply(doc, { type: "split_block", blockId: "b1", offset: 2, newBlockId: "n1", newBlockType: "heading", newBlockAttrs: { level: 3 } });
    expect(render(split.doc)).toBe("<h2>ab</h2><h3>cd</h3>");
    expect(render(apply(doc, { type: "split_block", blockId: "b1", offset: 2, newBlockId: "n1", newBlockType: "paragraph" }).doc)).toBe("<h2>ab</h2><p>cd</p>");
  });
});

describe("errors say what to fix", () => {
  const doc = parse("<p>ab</p><ul><li><p>c</p></li></ul>").doc;
  const cases: [string, Operation, string][] = [
    ["unknown block", { type: "insert_inline", blockId: "nope", offset: 0, inlines: [{ text: "x" }] }, "block_not_found"],
    ["offset past the end", { type: "remove_inline", blockId: "b1", offset: 1, length: 5 }, "offset_out_of_range"],
    ["text op on a container", { type: "add_mark", blockId: "b2", from: 0, to: 0, mark: { type: "bold" } }, "not_a_text_block"],
    ["duplicate id", { type: "insert_block", parentId: null, index: 0, block: { id: "b1", type: "paragraph", content: [] } }, "duplicate_block_id"],
    ["$ id", { type: "split_block", blockId: "b1", offset: 1, newBlockId: "$x" }, "invalid_operation"],
    ["move into own child", { type: "move_block", blockId: "b2", parentId: "b3", index: 0 }, "invalid_operation"],
    ["merge into itself", { type: "merge_block", blockId: "b1", intoBlockId: "b1" }, "invalid_operation"],
  ];
  for (const [name, op, code] of cases) {
    it(name, () => {
      const result = applyOperation(doc, op, defaultSchema);
      expect(!result.ok && result.error.code).toBe(code);
      expect(!result.ok && result.error.fix).toBeTruthy();
    });
  }

  it("inverting an op that was not applied explains how to get the filled-in form", () => {
    const result = invertOperation({ type: "remove_block", blockId: "b1" });
    expect(!result.ok && result.error.code).toBe("operation_not_filled_in");
  });
});

describe("createBlockId", () => {
  it("makes short ids that avoid taken ones and never start with $", () => {
    const taken = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const id = createBlockId((candidate) => taken.has(candidate));
      expect(id).toMatch(/^[0-9a-z]{8}$/);
      expect(taken.has(id)).toBe(false);
      taken.add(id);
    }
  });
});
