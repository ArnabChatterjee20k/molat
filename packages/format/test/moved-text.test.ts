// Text in blocks that don't fit where they are, with schemas of other shapes than the default one: it is moved, never dropped (#1069).
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { defaultSchemaSpec } from "@molat/engine";
import type { Block, BlockSpec, SchemaSpec } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { fromMarkdown } from "../src/index.ts";
import { unwrap, withoutIds } from "./docs.ts";

const container = (children: string[], lacksBy = false): BlockSpec => ({ kind: "container", children, ...(lacksBy ? { attrs: { by: {} } } : {}) });
const schemaWith = (blocks: Record<string, BlockSpec>, topLevel: string[] = []): SchemaSpec => ({
  ...defaultSchemaSpec,
  blocks: { ...defaultSchemaSpec.blocks, ...blocks },
  topLevel: [...defaultSchemaSpec.topLevel, ...topLevel],
});
const inBlocks = (types: readonly string[], text: string): string =>
  `${types.map((type) => `<!-- block:${type} -->\n`).join("")}${text}\n${[...types].reverse().map((type) => `<!-- /block:${type} -->\n`).join("")}`;
const read = (markdown: string, spec: SchemaSpec) => withoutIds(unwrap(fromMarkdown(markdown, spec)));
const paragraph = (text: string) => ({ type: "paragraph", content: [{ text }] });
const textOf = (blocks: readonly Block[]): string =>
  blocks.map((block) => (block.children ? textOf(block.children) : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""))).join(" ");

describe("text in blocks that don't fit where they are", () => {
  test("blocks with no place are unwrapped before what they hold is made to fit them", () => {
    const spec = schemaWith({ a: container(["c"]), b: container(["e"]), c: container(["e", "paragraph"], true), d: container(["b"]), e: container(["c"], true) });
    expect(read(inBlocks(["d", "a", "e"], "hello"), spec)).toEqual([paragraph("hello")]);
  });

  test("text isn't put in a block that lacks an attr when it has a place without it", () => {
    const spec = schemaWith({ a: container(["paragraph"], true), c: container(["d", "e"]), d: container(["a"], true), e: container(["a"]) }, ["e"]);
    expect(read(inBlocks(["c", "d"], "hello"), spec)).toEqual([paragraph("hello")]);
  });

  test("text gets the fewest containers it needs", () => {
    const spec = schemaWith({ board: container(["lane"]), lane: container(["card"]), card: container(["paragraph"]) }, ["board"]);
    expect(read(inBlocks(["board"], "hello"), spec)).toEqual([{ type: "board", children: [{ type: "lane", children: [{ type: "card", children: [paragraph("hello")] }] }] }]);
  });

  test("a block that lacks an attr and can't hold text at any depth gives way to its text", () => {
    const spec = schemaWith({ a: container(["a"], true) }, ["a"]);
    expect(read(inBlocks(["a", "a"], "hello"), spec)).toEqual([paragraph("hello")]);
  });

  const types = ["a", "b", "c", "d", "e"];
  const schemaArb = fc
    .tuple(fc.array(fc.tuple(fc.uniqueArray(fc.constantFrom(...types, "paragraph"), { minLength: 1, maxLength: 3 }), fc.boolean()), { minLength: 5, maxLength: 5 }), fc.subarray(types))
    .map(([specs, topLevel]) => ({ blocks: Object.fromEntries(specs.map(([children, lacksBy], i) => [types[i]!, container(children, lacksBy)])), topLevel }))
    // A block that takes no text at any depth has nowhere to keep it.
    .filter(({ blocks }) => {
      const holdText = new Set(["paragraph"]);
      for (let round = 0; round < types.length; round++) for (const type of types) if (blocks[type]!.children!.some((child) => holdText.has(child))) holdText.add(type);
      return types.every((type) => holdText.has(type));
    });
  interface Nested { readonly type: string; readonly hasAttr: boolean; readonly inside: readonly (Nested | null)[] }
  const { nested } = fc.letrec<{ nested: Nested; item: Nested | null }>((tie) => ({
    nested: fc.record({ type: fc.constantFrom(...types), hasAttr: fc.boolean(), inside: fc.array(tie("item"), { minLength: 1, maxLength: 3 }) }),
    item: fc.oneof({ maxDepth: 6 }, fc.constant(null), tie("nested")),
  }));

  test("no text is lost, whatever the blocks take", () => {
    fc.assert(
      fc.property(schemaArb, nested, ({ blocks, topLevel }, block) => {
        let words = 0;
        const write = (item: Nested | null): string => (item ? `<!-- block:${item.type}${item.hasAttr ? ' {"z":1}' : ""} -->\n${item.inside.map(write).join("")}<!-- /block:${item.type} -->\n\n` : `w${words++}\n\n`);
        const markdown = write(block);
        const kept = textOf(unwrap(fromMarkdown(markdown, schemaWith(blocks, topLevel))).blocks).split(" ").filter(Boolean);
        expect(kept).toEqual(Array.from({ length: words }, (_, i) => `w${i}`));
      }),
      { numRuns: propertyRuns() },
    );
  });
});
