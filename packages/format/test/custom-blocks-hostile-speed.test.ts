// The custom-block paths of the readers and writers on ~250 KB of hostile input (#142): each finishes within
// timeBudgetMs(), and fails, if at all, with the package's own error.
import { afterEach, describe, expect, test } from "vitest";
import { defineBlock } from "@molat/engine";
import type { Block, BlockDefinitionInput, Doc, SchemaSpec } from "@molat/engine";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { schema as baseSchema } from "./schema.ts";

const budget = timeBudgetMs();
const size = 250_000;

// The reads are synchronous: let the worker answer vitest's runner between tests.
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

const sized = (unit: string, length: number): string => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
const isPageUrl = (value: unknown): boolean => typeof value === "string" && value.length <= 2048 && /^https?:\/\/\S+$/.test(value);

let rendition = (block: Block): string => `<a href="${String(block.attrs?.url)}">x</a>`;
const cardInput: BlockDefinitionInput = {
  type: "embed",
  spec: { kind: "atom", attrs: { url: { validate: isPageUrl } } },
  toMarkdown: (block) => String(block.attrs?.url ?? ""),
  fromMarkdown: (line) => (isPageUrl(line) ? { url: line } : null),
  toHTML: (block) => rendition(block),
};
const card = defineBlock(cardInput);
const schema: SchemaSpec = { ...baseSchema, blocks: { ...baseSchema.blocks, embed: card.spec } };

const shapes: [name: string, unit: string][] = [
  ["bare URL lines", "https://example.com/a\n\n"],
  ["bare URL lines with id comments", "https://example.com/a <!-- b:abc -->\n\n"],
  ["lines that almost match", "https:/\n\n"],
  ["unclosed comments after a URL", "https://example.com/a <!--\n\n"],
  ["unclosed emphasis", "*a "],
  ["URLs in a list", "- https://example.com/a\n"],
  ["URLs in nested quotes", "> https://example.com/a\n"],
  ["one long URL", "https://example.com/aaaaaaaa"],
];

describe("fromMarkdown with custom blocks", () => {
  for (const [name, unit] of shapes) {
    test(name, () => {
      const input = sized(unit, size);
      const read = (): ReturnType<typeof fromMarkdown> => fromMarkdown(input, schema, { blocks: [card] });
      read();
      const { ms, value } = timeFastest(read);
      expect(ms).toBeLessThan(budget);
      if (!value.ok) expect(["too_large", "too_deep"]).toContain(value.error.code);
    });
  }

  test("a single line over the limit is not offered to the block", () => {
    let calls = 0;
    const counting = defineBlock({ ...cardInput, fromMarkdown: (line) => (calls++, isPageUrl(line) ? { url: line } : null) });
    const read = fromMarkdown(`https://${sized("a", 200_000)}\n`, schema, { blocks: [counting] });
    expect(read.ok).toBe(true);
    expect(calls).toBe(0);
  });
});

describe("the writers with custom blocks", () => {
  const many: Doc = { blocks: Array.from({ length: 3000 }, (_, i): Block => ({ id: `e${i}`, type: "embed", attrs: { url: `https://example.com/${i}` } })) };

  test("toMarkdown of thousands of blocks", () => {
    const write = (): string => toMarkdown(many, { ids: true, blocks: [card] });
    write();
    expect(timeFastest(write).ms).toBeLessThan(budget);
  });

  test("toMarkdown with a line over the limit uses the fallback syntax", () => {
    const long: Doc = { blocks: [{ id: "e1", type: "embed", attrs: { url: `https://${sized("a", 2000)}` } }] };
    const huge = defineBlock({ ...cardInput, toMarkdown: () => sized("a", 200_000) });
    const write = (): string => toMarkdown(long, { ids: true, blocks: [huge] });
    write();
    const { ms, value } = timeFastest(write);
    expect(ms).toBeLessThan(budget);
    expect(value).toContain("<!-- block:embed");
  });

  test("toHTML of a thousand blocks, read back", () => {
    const some: Doc = { blocks: many.blocks.slice(0, 1000) };
    const write = (): string => toHTML(some, { blocks: [card] });
    write();
    const { ms, value } = timeFastest(write);
    expect(ms).toBeLessThan(budget);
    expect(fromHTML(value, schema).ok).toBe(true);
  });

  for (const [name, make] of [
    ["deeply nested tags", () => `${"<b>".repeat(9000)}x${"</b>".repeat(9000)}`],
    ["tags nested just past the limit", () => `${"<b>".repeat(33)}x${"</b>".repeat(33)}`],
    ["unclosed openers", () => sized("<a ", 60_000)],
    ["many attributes", () => `<a ${sized("x ", 60_000)}>x</a>`],
    ["many angle brackets", () => sized("<", 60_000)],
    ["a rendition over the limit", () => sized("<b></b>", 200_000)],
  ] as [string, () => string][]) {
    test(`a rendition of ${name}`, () => {
      const html = make();
      rendition = () => html;
      const one: Doc = { blocks: [{ id: "e1", type: "embed", attrs: { url: "https://example.com/a" } }] };
      const write = (): string => toHTML(one, { blocks: [card] });
      write();
      const { ms, value } = timeFastest(write);
      rendition = (block) => `<a href="${String(block.attrs?.url)}">x</a>`;
      expect(ms).toBeLessThan(budget);
      expect(fromHTML(value, schema).ok).toBe(true);
    });
  }
});
