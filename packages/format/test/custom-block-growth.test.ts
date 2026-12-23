// Counts the steps of writing and reading documents whose lines several custom blocks look at (#622), in its own
// file because the counter has to load the code itself (test-support/step-count.ts).
import type { Block, BlockDefinition, Doc, SchemaSpec } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { defineBlock, fromMarkdown, schema: baseSchema, toMarkdown } = await loadCounted(async () => ({
  ...(await import("../src/index.ts")),
  ...(await import("./schema.ts")),
  ...(await import("@molat/engine")),
}));

const definition = (type: string, start: string): BlockDefinition =>
  defineBlock({
    type,
    spec: { kind: "atom", attrs: { value: { validate: (value) => typeof value === "string" } } },
    toMarkdown: (block) => String(block.attrs!.value),
    fromMarkdown: (line) => (line.startsWith(start) ? { value: line } : null),
  });

const blocks = [definition("card", "https://"), definition("video", "https://video"), definition("figure", "![")];
const schema: SchemaSpec = { ...baseSchema, blocks: { ...baseSchema.blocks, ...Object.fromEntries(blocks.map(({ type, spec }) => [type, spec])) }, topLevel: [...baseSchema.topLevel, ...blocks.map(({ type }) => type)] };

const many = (make: (index: number) => Omit<Block, "id">) => (count: number): Doc => ({ blocks: Array.from({ length: count }, (_, index) => ({ id: `b${index}`, ...make(index) })) });
const card = (value: string) => ({ type: "card", attrs: { value } });

describe("documents of lines custom blocks look at, 250 then 2000 blocks", () => {
  const shapes: [string, (count: number) => Doc][] = [
    ["lines one block takes", many((index) => card(`https://a.b/${index}`))],
    ["lines two blocks take", many((index) => card(`https://video/${index}`))],
    ["images a block takes", many((index) => ({ type: "image", attrs: { src: `${index}.png` } }))],
    ["text a block takes", many((index) => ({ type: "paragraph", content: [{ text: `https://a.b/${index}` }] }))],
    ["text of unclosed tags and comments", many(() => ({ type: "paragraph", content: [{ text: "https://<a <!-- ".repeat(20) }] }))],
    ["lines of unclosed comments and brackets", many(() => card(`https://${"[a](<!- ".repeat(50)}x`))],
  ];
  test.each(shapes.flatMap(([name, docOf]) => [false, true].map((ids): [string, (count: number) => Doc, boolean] => [`${name}, ${ids ? "with" : "without"} ids`, docOf, ids])))("%s", (_name, docOf, ids) => {
    const small = docOf(250);
    const large = docOf(2000);
    const writing = measureGrowth(() => toMarkdown(small, { ids, blocks }), () => toMarkdown(large, { ids, blocks }));
    expect(writing.ratio, writing.text).toBeLessThan(LINEAR_LIMIT);
    const written = [small, large].map((doc) => toMarkdown(doc, { ids, blocks })) as [string, string];
    const read = (text: string) => () => {
      const result = fromMarkdown(text, schema, { blocks, maxLength: 4_000_000, maxWork: Number.POSITIVE_INFINITY });
      expect(result.ok).toBe(true);
    };
    const reading = measureGrowth(read(written[0]), read(written[1]));
    expect(reading.ratio, reading.text).toBeLessThan(LINEAR_LIMIT);
  });

  test("one block with a line form as long as it can be costs the same steps per character as a short one", () => {
    const value = (length: number): Doc => ({ blocks: [{ id: "b", ...card(`https://${"<a ".repeat(length / 3)}x`) }] });
    const growth = measureGrowth(() => toMarkdown(value(480), { blocks }), () => toMarkdown(value(3840), { blocks }));
    expect(growth.ratio, growth.text).toBeLessThan(LINEAR_LIMIT);
  });
});
