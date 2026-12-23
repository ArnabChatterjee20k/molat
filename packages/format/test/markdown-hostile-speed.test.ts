// fromMarkdown on ~250 KB of the worst Markdown we know: every shape reads within timeBudgetMs()
// or fails with `too_large`, and the largest input of that shape the reader accepts reads within
// it too. The parser is linear but costs time per line, list item, table cell and
// emphasis, link or code mark, so the reader refuses more than `maxWork` of them (markdown/work.ts).
import { afterEach, describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { defaultMarkdownMaxWork, fromMarkdown, markdownWorkOf } from "../src/index.ts";
import { markdownWork } from "../src/markdown/work.ts";
import { schema } from "./schema.ts";

const budget = timeBudgetMs();

// The reads are synchronous: let the worker answer vitest's runner between tests.
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

/** `unit` repeated to `size` characters. */
const sized = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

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
  ["short lines ended by CR", "a\r"],
  ["short lines ended by CRLF", "a\r\n"],
  ["hard breaks ended by CR", "a  \r"],
  ["list items ended by CR", "- a\r"],
  ["nested ordered markers", "1. ".repeat(40) + "a\n"],
  ["nested ordered parens", "1) ".repeat(40) + "a\n"],
  ["nested quotes", "> ".repeat(40) + "a\n"],
  ["quote markers without spaces", ">".repeat(80) + " a\n"],
  ["mixed containers", "> - 1. ".repeat(10) + "a\n"],
  ["tab-indented markers", "\t- ".repeat(30) + "a\n"],
  ["marker then tab", "-\t".repeat(30) + "a\n"],
  ["deep indentation", " ".repeat(118) + "b\n"],
  ["closed inline tags", "<b>a</b> "],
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

/** The longest repetition of `unit` (at most 250 KB) whose estimated work is within the default limit. */
const largestAccepted = (unit: string, head = ""): string => {
  let low = 0;
  let high = Math.ceil(250_000 / unit.length);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (markdownWorkOf(head + unit.repeat(middle)) <= defaultMarkdownMaxWork) low = middle;
    else high = middle - 1;
  }
  return head + unit.repeat(low);
};

describe("fromMarkdown on 250 KB of hostile shapes", () => {
  test.each(shapes)("%s: reads within budget or fails with too_large", (_, unit) => {
    const markdown = sized(unit, 250_000);
    fromMarkdown(markdown, schema);
    const { value: result, ms } = timeFastest(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok || result.error.code).toSatisfy((outcome: unknown) => outcome === true || outcome === "too_large");
  });

  test.each(shapes)("%s: the most the reader accepts reads within budget", (_, unit) => {
    const markdown = largestAccepted(unit);
    fromMarkdown(markdown, schema);
    const { value: result, ms } = timeFastest(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
  });

  test.each([
    ["short lines in a fence", "a\n"],
    ["blank lines in a fence", "\n"],
    ["CR lines in a fence", "a\r"],
    ["delimiters in a fence", "*a [b](c) <d> \\\n"],
  ])("%s: the most the reader accepts reads within budget", (_, unit) => {
    const markdown = largestAccepted(unit, "```\n");
    fromMarkdown(markdown, schema);
    const { value: result, ms } = timeFastest(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
    expect(fromMarkdown("```\n" + sized(unit, 250_000), schema)).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test.each([
    ["spaces inside a line", (blanks: string) => `a${blanks}x\n`],
    ["tabs inside a line", (blanks: string) => `a${blanks.replaceAll(" ", "\t")}x\n`],
    ["spaces inside a quote", (blanks: string) => `> a${blanks}x\n> b\n`],
    ["spaces inside text before an image", (blanks: string) => `a${blanks}x ![b](c.png)\n`],
  ])("250 KB of %s: reads within budget", (_, markdownWith) => {
    const markdown = markdownWith(" ".repeat(250_000));
    fromMarkdown(markdown, schema);
    const { value: result, ms } = timeFastest(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
  });

  // Lines that look like a fence to a simple scan but are not one to the parser, followed by the
  // nested-ordered-markers unit, which is expensive on every line.
  test.each([
    ["a backtick fence whose info string has a backtick", "```a`\n"],
    ["a fence indented in a list item that ends at the margin", "- a\n  ```\n"],
    ["a fence line inside an HTML block", "<div>\n```\n\n"],
    ["a fence line inside <pre>", "<pre>\n```\n</pre>\n"],
    ["a fence line inside a comment", "<!--\n```\n-->\n"],
  ])("%s, then nested ordered markers: reads within budget or is too_large", (_, head) => {
    const unit = "1. ".repeat(40) + "a\n";
    const markdown = head + sized(unit, 250_000);
    const { value: result, ms } = timeFastest(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok || result.error.code).toSatisfy((outcome: unknown) => outcome === true || outcome === "too_large");
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
    const accepted = largestAccepted(unit, head);
    fromMarkdown(accepted, schema);
    const fastest = timeFastest(() => fromMarkdown(accepted, schema));
    expect(fastest.ms).toBeLessThan(budget);
    expect(fastest.value.ok).toBe(true);
  });

  // Lines after a line that only looks like a fence count for less than they would without it (#549).
  test.each(
    ["```a`\n", "<div>\n```\n\n", "- a\n  ```\n"].flatMap((head) => ["a  \n", "a\n"].map((unit): [string, string] => [head, unit])),
  )("%j, then lines of %j: the most the reader accepts reads within budget", (head, unit) => {
    const markdown = largestAccepted(unit, head);
    fromMarkdown(markdown, schema);
    const { value: result, ms } = timeFastest(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
  });

  test("a 60-deep list followed by lines indented 118 spaces: the most the reader accepts reads within budget", () => {
    const list = "- ".repeat(60) + "a\n";
    const lines = (count: number): string => list + (" ".repeat(118) + "b\n").repeat(count);
    let low = 0;
    let high = 2_100;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (markdownWorkOf(lines(middle)) <= defaultMarkdownMaxWork) low = middle;
      else high = middle - 1;
    }
    const markdown = lines(low);
    fromMarkdown(markdown, schema);
    const { value: result, ms } = timeFastest(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
    expect(fromMarkdown(lines(2_100), schema)).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test("a refusal says the limit and how to raise it", () => {
    const result = fromMarkdown("*a ".repeat(50_000), schema);
    expect(result).toMatchObject({ ok: false, error: { code: "too_large", details: { maxWork: 120_000 } } });
    expect(fromMarkdown("*a ".repeat(50_000), schema, { maxWork: 10_000_000 }).ok).toBe(true);
  });
});

describe("the work estimate", () => {
  test("a hard break written as two trailing spaces costs what one written as a backslash does", () => {
    // Two spaces are one character more than a backslash.
    expect(markdownWork("a  \nb")).toBeCloseTo(markdownWork("a\\\nb") + 0.1);
    expect(markdownWork("a  \r\nb")).toBeCloseTo(markdownWork("a\\\r\nb") + 0.1);
    // The second space makes the break: one more character and one delimiter.
    expect(markdownWork("a  \nb") - markdownWork("a \nb")).toBeCloseTo(8.1);
    // Trailing spaces on the last line, or on a line of nothing but spaces, are no hard break.
    expect(markdownWork("a  ") - markdownWork("a ")).toBeCloseTo(0.1);
    expect(markdownWork("  \nb") - markdownWork(" \nb")).toBeCloseTo(5.1);
  });

  test("a link's closing parenthesis is a delimiter like its opening one", () => {
    expect(markdownWork("[a](b)") - markdownWork("[a](b")).toBeCloseTo(8.1);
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
