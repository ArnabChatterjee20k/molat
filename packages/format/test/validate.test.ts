import { describe, expect, test } from "vitest";
import { validateDoc, type SchemaProblem } from "../src/index.ts";
import { everything } from "./docs.ts";
import { schema as wholeSchema } from "./schema.ts";

/** With a container that holds only some blocks, so a block it doesn't allow can be reported. */
const schema = { ...wholeSchema, blocks: { ...wholeSchema.blocks, callout: { ...wholeSchema.blocks.callout!, children: ["paragraph", "bullet_list"] } } };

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

  // Unknown names (the "glow" mark, the "align" attr, the "spark" atom, the "nope" block) are not problems,
  // and inside a block of unknown type only the shape is checked (an empty run there is not a problem).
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
        { id: "k", type: 7 },
        { id: "l", type: "nope", content: [{ text: "" }], children: [] },
      ],
    };
    expect(problems(d)).toEqual([
      { path: "blocks[0].content[0].text", code: "empty_text" },
      { path: "blocks[0].content[1].marks[2]", code: "duplicate_mark" },
      { path: "blocks[1].id", code: "duplicate_id" },
      { path: "blocks[1].attrs.level", code: "invalid_attr" },
      { path: "blocks[2].id", code: "missing_id" },
      { path: "blocks[2].type", code: "block_not_allowed" },
      { path: "blocks[2].children", code: "empty_container" },
      { path: "blocks[3].content[0].marks[0].type", code: "mark_not_allowed" },
      { path: "blocks[3].content[1].type", code: "atom_not_allowed" },
      { path: "blocks[4].content", code: "unexpected_content" },
      { path: "blocks[4].children", code: "missing_children" },
      { path: "blocks[5].content[0].marks[1]", code: "overlapping_mark" },
      { path: "blocks[6].attrs.src", code: "missing_attr" },
      { path: "blocks[7].attrs.tone", code: "invalid_attr" },
      { path: "blocks[7].children[0].type", code: "block_not_allowed" },
      { path: "blocks[7].children[0].attrs.level", code: "missing_attr" },
      { path: "blocks[9].id", code: "invalid_id" },
      { path: "blocks[10].type", code: "missing_type" },
      { path: "blocks[11]", code: "unexpected_children" },
    ]);
  });

  test("allows overlapping marks of a type whose spec allows it", () => {
    const run = { text: "x", marks: [{ type: "note", attrs: { id: "1" } }, { type: "note", attrs: { id: "2" } }] };
    expect(problems({ blocks: [{ id: "a", type: "paragraph", content: [run] }] })).toEqual([]);
  });

  test("reports marks that exclude each other", () => {
    const strict = { ...schema, marks: { ...schema.marks, code: { excludes: ["bold"] } } };
    const result = validateDoc({ blocks: [{ id: "a", type: "paragraph", content: [{ text: "x", marks: [{ type: "bold" }, { type: "code" }] }] }] }, strict);
    expect(result.ok ? [] : (result.error.details!.problems as SchemaProblem[]).map((p) => p.code)).toEqual(["excluded_mark"]);
  });
});

describe("names that match Object.prototype", () => {
  test("validateDoc accepts them as unknown content, not as built-ins", () => {
    const doc = {
      blocks: [
        { id: "a", type: "constructor" },
        { id: "b", type: "paragraph", attrs: { toString: "x" }, content: [{ text: "t", marks: [{ type: "__proto__" }] }, { type: "hasOwnProperty" }] },
      ],
    };
    expect(validateDoc(doc, schema)).toEqual({ ok: true, value: doc });
  });
});
