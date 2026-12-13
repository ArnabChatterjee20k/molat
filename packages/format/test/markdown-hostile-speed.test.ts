// fromMarkdown on ~250 KB of the worst Markdown we know: every shape reads within timeBudgetMs()
// or fails with `too_large`, and the largest input of that shape the reader accepts reads within
// it too. micromark is linear but costs a few microseconds per line, list item, table cell and
// emphasis, link or code mark, so the reader refuses more than `maxWork` of them (markdown/work.ts).
import { afterEach, describe, expect, test } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { fromMarkdown } from "../src/index.ts";
import { markdownWork } from "../src/markdown/work.ts";
import { schema } from "./schema.ts";

const budget = timeBudgetMs();

// The reads are synchronous: let the worker answer vitest's runner between tests.
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

/** `unit` repeated to `size` characters. */
const sized = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

/** The fastest of three timed reads after one warm-up read, so a collection or a busy runner in one doesn't fail the test. */
const timeFastest = <T>(read: () => T): { result: T; ms: number } => {
  read();
  let ms = Number.POSITIVE_INFINITY;
  let result!: T;
  for (let run = 0; run < 3; run++) {
    const start = performance.now();
    result = read();
    ms = Math.min(ms, performance.now() - start);
  }
  return { result, ms };
};

const shapes: [name: string, unit: string][] = [
  ["unclosed emphasis", "*a "],
  ["unclosed underscore emphasis", "_a "],
  ["unmatched [", "["],
  ["unmatched [a](", "[a]("],
  ["unclosed comments", "<!--"],
  ["backticks", "`"],
  ["unmatched code spans", "`` a "],
  ["strikethrough openers", "~~a "],
  ["autolink openers", "<http://a "],
  ["angle brackets", "<a"],
  ["image openers", "!["],
  ["strong openers", "**a "],
  ["links", "[a](b) "],
  ["entities", "&amp;"],
  ["escapes", "\\*"],
  ["one-row pipe tables", "|a|\n"],
  ["ragged pipe rows", "|a|b|c|\n|a|\n|a|b|\n"],
  ["many short pipe tables", "|a|\n|-|\n|b|\n\n"],
  ["padded pipe tables", "| a | b |\n| - | - |\n| 1 | 2 |\n"],
  ["pipes in one line", "|a"],
  ["short lines", "a\n"],
  ["blank-separated paragraphs", "a\n\n"],
  ["hard breaks", "a  \n"],
  ["list items", "- a\n"],
  ["nested lists", "- a\n  - b\n    - c\n"],
  ["task items", "- [ ] a\n"],
  ["ordered items", "1. a\n"],
  ["headings", "# a\n"],
  ["setext headings", "a\n=\n"],
  ["thematic breaks", "a\n---\n"],
  ["quotes", "> a\n"],
  ["fences", "```\n"],
  ["indented code", "    a\n"],
  ["definitions", "[a]: b\n"],
];

/** The longest repetition of `unit` (at most 250 KB) that the reader does not turn away as `too_large`. */
const largestAccepted = (unit: string): string => {
  let low = 0;
  let high = Math.ceil(250_000 / unit.length);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const result = fromMarkdown(unit.repeat(middle), schema);
    if (result.ok) low = middle;
    else high = middle - 1;
  }
  return unit.repeat(low);
};

describe("fromMarkdown on 250 KB of hostile shapes", () => {
  test.each(shapes)("%s: reads within budget or fails with too_large", (_, unit) => {
    const markdown = sized(unit, 250_000);
    const { result, ms } = timeFastest(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok || result.error.code).toSatisfy((outcome: unknown) => outcome === true || outcome === "too_large");
  });

  test.each(shapes)("%s: the most the reader accepts reads within budget", (_, unit) => {
    const markdown = largestAccepted(unit);
    const { result, ms } = timeFastest(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
  });

  test("a refusal says the limit and how to raise it", () => {
    const result = fromMarkdown("*a ".repeat(50_000), schema);
    expect(result).toMatchObject({ ok: false, error: { code: "too_large", details: { maxWork: 120_000 } } });
    expect(fromMarkdown("*a ".repeat(50_000), schema, { maxWork: 10_000_000 }).ok).toBe(true);
  });
});

describe("ordinary documents are under the work limit", () => {
  test("256 KiB of plain text reads", () => {
    expect(fromMarkdown(sized("lorem ipsum dolor sit amet, consectetur adipiscing elit. ", 256 * 1024), schema).ok).toBe(true);
  });

  test("prose with emphasis, links and code every few words reads up to 40 KB", () => {
    const prose = sized("Hello *world*, see [the docs](https://example.com/a) and `code` here.\n\n", 40_000);
    expect(markdownWork(prose)).toBeLessThan(120_000);
    expect(fromMarkdown(prose, schema).ok).toBe(true);
  });

  test("a 500-row table and a 2000-item list read", () => {
    expect(fromMarkdown("| a | b | c |\n| - | - | - |\n" + "| 1 | 2 | 3 |\n".repeat(500), schema).ok).toBe(true);
    expect(fromMarkdown("- item\n".repeat(2_000), schema).ok).toBe(true);
  });
});
