// Blocks that lack an attr their type requires, nested in each other: each is read once, whatever its parent takes (#1069).
import { describe, expect, test } from "vitest";
import { defaultSchemaSpec } from "@molat/engine";
import type { Block, SchemaSpec } from "@molat/engine";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown } from "../src/index.ts";
import { unwrap } from "./docs.ts";

const lacking = { by: {} };
const spec: SchemaSpec = {
  ...defaultSchemaSpec,
  blocks: {
    ...defaultSchemaSpec.blocks,
    deck: { kind: "container", children: ["a"] },
    a: { kind: "container", children: ["b", "c", "paragraph"], attrs: lacking },
    b: { kind: "container", children: ["paragraph"], attrs: lacking },
    c: { kind: "container", children: ["a"], attrs: lacking },
    // One that can stay as it is. Nothing it takes can hold a paragraph, so the text in it goes, as before.
    d: { kind: "container", children: ["c"] },
  },
  topLevel: [...defaultSchemaSpec.topLevel, "deck", "d"],
};

const nested = (types: readonly string[], depth: number, inside: string): string => {
  const names = Array.from({ length: depth }, (_, i) => types[i % types.length]!);
  return `<!-- block:deck -->\n${names.map((name) => `<!-- block:${name} -->\n`).join("")}${inside}\n${names.reverse().map((name) => `<!-- /block:${name} -->\n`).join("")}<!-- /block:deck -->\n`;
};
const nestedHtml = (types: readonly string[], depth: number, inside: string): string =>
  `<div data-type="deck">${Array.from({ length: depth }, (_, i) => `<div data-type="${types[i % types.length]}">`).join("")}${inside}${"</div>".repeat(depth + 1)}`;

const textOf = (blocks: readonly Block[]): string =>
  blocks.map((block) => (block.children ? textOf(block.children) : (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join(""))).join("");

describe("nested blocks that lack a required attr are read within the time budget, and keep what has a place", () => {
  const shapes = [["c", "b"], ["b", "c"], ["a", "b", "c"], ["b"], ["c"], ["d"], ["d", "b"], ["d", "a", "b"]];
  // A few levels under the most a document may have, as some blocks are given a container.
  test.each(shapes.flatMap((types) => [30, 90].map((depth) => [types.join(" in "), depth, types] as const)))("%s, %i deep", (_name, depth, types) => {
    for (const read of [() => fromMarkdown(nested(types, depth, "text"), spec), () => fromHTML(nestedHtml(types, depth, "<p>text</p>"), spec)]) {
      const { ms, value } = timeFastest(read);
      expect(ms).toBeLessThan(timeBudgetMs());
      expect(value.ok).toBe(true);
      expect(textOf(unwrap(value).blocks)).toBe(types[0] === "d" && types.length < 3 ? "" : "text");
    }
  });

  test.each(shapes.map((types) => [types.join(" in "), types] as const))("%s, 90 deep around 2,000 paragraphs and a block with no place", (_name, types) => {
    const inside = `${"x\n\n".repeat(2_000)}<!-- block:image {"alt":"y"} /-->\n`;
    const { ms, value } = timeFastest(() => fromMarkdown(nested(types, 90, inside), spec, { maxLength: 1e6 }));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(value.ok).toBe(true);
  });
});
