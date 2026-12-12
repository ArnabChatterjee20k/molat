import { describe, expect, test } from "vitest";
import { fromHTML, fromMarkdown, validateDoc, type SchemaProblem } from "../src/index.ts";
import { everything } from "./docs.ts";
import { countingIds, schema } from "./schema.ts";

const problems = (doc: unknown): Pick<SchemaProblem, "path" | "code">[] => {
  const result = validateDoc(doc, schema);
  if (result.ok) return [];
  expect(result.error.code).toBe("schema_violation");
  return (result.error.details!.problems as SchemaProblem[]).map(({ path, code }) => ({ path, code }));
};

describe("validateDoc", () => {
  test("accepts a valid document and returns it", () => {
    const d = everything();
    expect(validateDoc(d, schema)).toEqual({ ok: true, value: d });
  });

  test("rejects what is not a document", () => {
    expect(problems(null)).toEqual([{ path: "", code: "not_a_doc" }]);
    expect(problems({ blocks: {} })).toEqual([{ path: "", code: "not_a_doc" }]);
  });

  test("lists every problem with a path an agent can follow", () => {
    const d = {
      blocks: [
        { id: "a", type: "paragraph", content: [{ text: "" }, { text: "x", marks: [{ type: "glow" }, { type: "bold" }, { type: "bold" }] }] },
        { id: "a", type: "heading", attrs: { level: 9, align: "left" }, content: [] },
        { type: "list_item", children: [] },
        { id: "c", type: "code_block", content: [{ text: "x", marks: [{ type: "bold" }] }, { type: "mention", attrs: { id: "u" } }] },
        { id: "d", type: "bullet_list", content: [] },
        { id: "e", type: "paragraph", content: [{ text: "l", marks: [{ type: "link", attrs: { href: "a" } }, { type: "link", attrs: { href: "b" } }] }] },
        { id: "f", type: "image" },
        { id: "g", type: "callout", attrs: { tone: Number.NaN }, children: [{ id: "h", type: "heading", content: [{ type: "spark" }] }] },
        { id: "i", type: "nope" },
        { id: "$j", type: "paragraph", content: [] },
      ],
    };
    expect(problems(d)).toEqual([
      { path: "blocks[0].content[0].text", code: "empty_text" },
      { path: "blocks[0].content[1].marks[0].type", code: "unknown_mark" },
      { path: "blocks[0].content[1].marks[2]", code: "duplicate_mark" },
      { path: "blocks[1].id", code: "duplicate_id" },
      { path: "blocks[1].attrs.level", code: "invalid_attr" },
      { path: "blocks[1].attrs.align", code: "unknown_attr" },
      { path: "blocks[2].id", code: "missing_id" },
      { path: "blocks[2].type", code: "block_not_allowed" },
      { path: "blocks[3].content[0].marks[0].type", code: "mark_not_allowed" },
      { path: "blocks[3].content[1].type", code: "atom_not_allowed" },
      { path: "blocks[4].content", code: "unexpected_content" },
      { path: "blocks[4].children", code: "missing_children" },
      { path: "blocks[5].content[0].marks[1]", code: "overlapping_mark" },
      { path: "blocks[6].attrs.src", code: "missing_attr" },
      { path: "blocks[7].attrs.tone", code: "invalid_attr" },
      { path: "blocks[7].children[0].type", code: "block_not_allowed" },
      { path: "blocks[7].children[0].attrs.level", code: "missing_attr" },
      { path: "blocks[7].children[0].content[0].type", code: "unknown_atom" },
      { path: "blocks[8].type", code: "unknown_block" },
      { path: "blocks[9].id", code: "invalid_id" },
    ]);
  });

  test("allows overlapping marks of a type whose spec allows it", () => {
    const run = { text: "x", marks: [{ type: "comment", attrs: { id: "1" } }, { type: "comment", attrs: { id: "2" } }] };
    expect(problems({ blocks: [{ id: "a", type: "paragraph", content: [run] }] })).toEqual([]);
  });

  test("reports marks that exclude each other", () => {
    const strict = { ...schema, marks: { ...schema.marks, code: { excludes: ["bold"] } } };
    const result = validateDoc({ blocks: [{ id: "a", type: "paragraph", content: [{ text: "x", marks: [{ type: "bold" }, { type: "code" }] }] }] }, strict);
    expect(result.ok ? [] : (result.error.details!.problems as SchemaProblem[]).map((p) => p.code)).toEqual(["excluded_mark"]);
  });
});

describe("names that match Object.prototype", () => {
  test("validateDoc reports them as unknown", () => {
    const doc = {
      blocks: [
        { id: "a", type: "constructor" },
        { id: "b", type: "paragraph", attrs: { toString: "x" }, content: [{ text: "t", marks: [{ type: "__proto__" }] }, { type: "hasOwnProperty" }] },
      ],
    };
    expect(problems(doc)).toEqual([
      { path: "blocks[0].type", code: "unknown_block" },
      { path: "blocks[1].attrs.toString", code: "unknown_attr" },
      { path: "blocks[1].content[0].marks[0].type", code: "unknown_mark" },
      { path: "blocks[1].content[1].type", code: "unknown_atom" },
    ]);
  });

  test("readers drop them", () => {
    const markdown = `<!-- block:constructor {"valueOf":1} /-->\n\n<span data-mark="__proto__">a</span> <span data-atom="toString">b</span> <span data-mark="constructor">c</span>\n`;
    const read = fromMarkdown(markdown, schema, { createId: countingIds() });
    expect(read).toEqual({ ok: true, value: { blocks: [{ id: "n1", type: "paragraph", content: [{ text: "a  c" }] }] } });
    const html = fromHTML(`<div data-type="constructor"></div><p><span data-mark="__proto__">a</span></p>`, schema, { createId: countingIds() });
    expect(html).toEqual({ ok: true, value: { blocks: [{ id: "n1", type: "paragraph", content: [{ text: "a" }] }] } });
  });
});
