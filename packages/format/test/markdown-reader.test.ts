// The Markdown reader (markdown/block-parser.ts, inline-parser.ts, parse.ts) against the
// CommonMark 0.31.2 spec examples and the GFM extension examples, on hostile input at 1 MB, and
// in round trips with the writer. The spec examples are test data from the spec documents
// (CC-BY-SA 4.0, see fixtures/commonmark/NOTICE.md).
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromMarkdown, toMarkdown } from "../src/index.ts";
import { maxDelimiters } from "../src/markdown/dense.ts";
import { parseMarkdown } from "../src/markdown/parse.ts";
import { renderHtml } from "./commonmark-html.ts";
import { randomDoc, seeded } from "./random.ts";
import { schema } from "./schema.ts";

interface SpecExample {
  markdown: string;
  html: string;
  example: number;
  section: string;
  extension?: string;
}

const examples = (name: string): SpecExample[] => JSON.parse(readFileSync(new URL(`fixtures/commonmark/${name}`, import.meta.url), "utf8")) as SpecExample[];

const html = (markdown: string, hasAutolinkLiterals = false): string => renderHtml(parseMarkdown(markdown, { hasAutolinkLiterals }));

afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

describe("CommonMark 0.31.2 spec examples", () => {
  const all = examples("commonmark-0.31.2.json");

  test("are all present", () => {
    expect(all).toHaveLength(652);
  });

  test.each(all.map((example) => [example.example, example.section, example] as const))("example %i (%s)", (_number, _section, example) => {
    expect(html(example.markdown)).toBe(example.html);
  });
});

describe("GFM extension examples", () => {
  const all = examples("gfm-0.29-extensions.json");

  // The GFM spec marks its task list examples "disabled"; they are run here all the same.
  test("cover tables, task lists, strikethrough and autolinks", () => {
    expect(new Set(all.map((example) => example.section))).toEqual(
      new Set(["Tables (extension)", "Task list items (extension)", "Strikethrough (extension)", "Autolinks (extension)"]),
    );
  });

  test.each(all.map((example) => [example.example, example.section, example] as const))("example %i (%s)", (_number, _section, example) => {
    expect(html(example.markdown, example.extension === "autolink")).toBe(example.html);
  });

  test("extended autolinks are off unless asked for", () => {
    expect(html("www.commonmark.org")).toBe("<p>www.commonmark.org</p>\n");
  });

  // #658: a checkbox must open the item's first paragraph as written, not the text left after
  // its link reference definitions.
  test.each([
    ["- [a]: /u\n  [ ] foo", "<ul>\n<li>[ ] foo</li>\n</ul>\n"],
    ["- [a]: /u\n  [x] foo", "<ul>\n<li>[x] foo</li>\n</ul>\n"],
  ])("a list item that opens with a definition is not a task item: %j", (markdown, expected) => {
    expect(html(markdown)).toBe(expected);
  });
});

describe("brackets that share a run of text", () => {
  test.each([
    ["an opener after an escape and a reference", "\\*&amp;[a](u)b", '<p>*&amp;<a href="u">a</a>b</p>\n'],
    ["unclosed openers around a link", "[x [y [a](u) z]", '<p>[x [y <a href="u">a</a> z]</p>\n'],
    ["images inside an image and a link", "[p![q![r](s)t](v)w](x)", '<p><a href="x">p<img src="v" alt="qrt" />w</a></p>\n'],
    ["a link stops the openers before it, but not an image", "![a [b [c](d) e](f) g](h)", '<p><img src="h" alt="a [b c e](f) g" /></p>\n'],
    ["an opener after a line ending", "a \n [b](u)", '<p>a\n<a href="u">b</a></p>\n'],
    ["an opener that starts the text left after a link", "[a](b)[c [d](e)", '<p><a href="b">a</a>[c <a href="e">d</a></p>\n'],
  ])("%s", (_name, markdown, expected) => {
    expect(html(markdown)).toBe(expected);
  });
});

describe("where the reader follows the spec and micromark did not", () => {
  test.each([
    ["a code span's line ending reads as a space", "`a\nb`", "<p><code>a b</code></p>\n"],
    ["a list item can start with an empty list item", "- -", "<ul>\n<li>\n<ul>\n<li></li>\n</ul>\n</li>\n</ul>\n"],
    ["an inline tag on a lazy line is paragraph text", "> a\n<span>", "<blockquote>\n<p>a\n<span></p>\n</blockquote>\n"],
    ["symbols count as punctuation for emphasis flanking", "a*\u{1F600}*a", "<p>a*\u{1F600}*a</p>\n"],
    ["the rule of 3 uses the runs' lengths as written", "*a**b*", "<p><em>a**b</em></p>\n"],
  ])("%s", (_name, markdown, expected) => {
    expect(html(markdown)).toBe(expected);
  });
});

describe("hostile Markdown up to 1 MB reads within budget", () => {
  const budget = timeBudgetMs();
  const megabyte = (unit: string): string => unit.repeat(Math.ceil(1_048_576 / unit.length)).slice(0, 1_048_576);
  const halfMegabyte = (unit: string): string => unit.repeat(Math.ceil(524_288 / unit.length)).slice(0, 524_288);

  // Openers with no closer, each of which would search the rest of the text. That search is a native
  // `indexOf`, so fast that at 512 KB a rescan per opener could pass; at 1 MB these read in about
  // 30 ms, far below the budget.
  test.each(["a <!-- ", "a <? ", "a <!A ", "a <![CDATA[ "])("one paragraph of %j, 1 MB", (unit) => {
    const markdown = megabyte(unit);
    const read = () => parseMarkdown(markdown, { maxDelimiters });
    read();
    expect(timeFastest(read).ms).toBeLessThan(budget);
  });

  // Repeated openers and unmatched delimiters, one paragraph each; the shapes PR #10's reviews found
  // quadratic in micromark or in the reader around it, and the constructs that scan ahead. Read at
  // 512 KB: at 1 MB the slowest took over 500 ms on a slow runner (#687), and a character-by-character
  // rescan per opener at 512 KB would still take far more than the budget. markdown-growth.test.ts
  // counts the steps of these shapes, and of the ones that make a block or a node every few
  // characters: a 1 MB read of those is mostly the garbage collector's time.
  test.each([
    "*_", "~a", "*a", "a_ ", "**a", "*a*_", "**b**a! ", "\\*a] ", "a!\n", "<a ", "</a ", '<a b="', "<a b='",
    "<a b=c ", "<http:", "[a]", "[a][", "[a](", "[a](y(x)", "[a](<", '[a](b "', "](", "[", "a]", "![", "![[[a]", "[![a](b)", "[x]: <", "``a`", "&#", "&amp;",
  ])("one paragraph of %j, 512 KB", (unit) => {
    const markdown = halfMegabyte(unit);
    const read = () => parseMarkdown(markdown, { maxDelimiters });
    read();
    expect(timeFastest(read).ms).toBeLessThan(budget);
  });

  // Extended autolinks (#648): a start before every few characters, each of which would read the rest
  // of the domain, and long runs of what is trimmed from a URL's end (whole units, so that the last
  // one is trimmed).
  test.each([
    ["", "www.a_"], ["", "www.a.b_"], ["", "http://www.a_"], ["", "a@www.a_"], ["", "a@b_"], ["", "a@b."], ["", "www.a.b "],
    ["www.a.b/", ")"], ["www.a.b/", "&a;"], ["www.a.b/", ")&a;."], ["www.a.b/", "a;"],
  ])("extended autolinks in one paragraph of %j then %j, 1 MB", (start, unit) => {
    const markdown = start + unit.repeat(Math.ceil(1_048_576 / unit.length));
    const read = () => parseMarkdown(markdown, { maxDelimiters, hasAutolinkLiterals: true });
    read();
    expect(timeFastest(read).ms).toBeLessThan(budget);
  });

  // Block shapes: unclosed blocks, definitions, setext headings, nesting.
  test.each([
    "[a]: x\n", "[a]:\n", "[a]: <b\n", "```\n", "<div>\n", "<!--\n", "    a\n", "\t- a\n", "> > x\n", "* * *\n",
  ])("a document of %j", (unit) => {
    const markdown = megabyte(unit);
    const read = () => parseMarkdown(markdown, { maxDelimiters });
    read();
    expect(timeFastest(read).ms).toBeLessThan(budget);
  });

  test.each([
    ["a paragraph of lazy lines of `*_` under list markers", "a\n" + megabyte(`    - ${"*_".repeat(499)}\n`)],
    ["blank lines under 99 nested list items", `${"- ".repeat(99)}x\n` + "\n".repeat(1_048_576)],
  ])("%s", (_name, markdown) => {
    const read = () => parseMarkdown(markdown, { maxDelimiters });
    read();
    expect(timeFastest(read).ms).toBeLessThan(budget);
  });

  // Work per run that is constant but large (keying and sorting all 199 marks for every run) is 8x
  // the time for 8x the input, so growth can't show it. This compares a 256 KB read against one where
  // the 199 tags all carry one mark. Each run sharing one marks array keeps the two about equal;
  // giving each run its own array of 199 marks makes the distinct read about 4x slower. It is timed,
  // not counted, because copying an array is one step however long it is.
  test("256 KB of short runs under 199 distinct open inline tags reads about as fast as under 199 copies of one", () => {
    const size = 256 * 1024;
    const opens = (id: (index: number) => string) => Array.from({ length: 199 }, (_, index) => `<span data-mark="note" data-attrs='{"id":"${id(index)}"}'>`).join("");
    const under = (tags: string) => tags + "a</i>".repeat(Math.ceil(size / 5)).slice(0, size - tags.length);
    const distinctTags = opens((index) => `c${index}`);
    const distinct = under(distinctTags);
    const same = under(opens(() => "c0").padEnd(distinctTags.length, " "));
    const read = (markdown: string) => () => void fromMarkdown(markdown, schema, { maxLength: size, maxWork: Number.POSITIVE_INFINITY });
    read(distinct)();
    read(same)();
    expect(timeFastest(read(distinct)).ms / Math.max(timeFastest(read(same)).ms, 1)).toBeLessThan(2);
  });

  test.each(["> ", "- * ", "1. "])("%j nested on one line is too_deep, not a stack overflow", (unit) => {
    expect(() => parseMarkdown(megabyte(unit))).toThrow(expect.objectContaining({ failure: expect.objectContaining({ code: "too_deep" }) }));
  });

  test("100k link reference definitions read without overflowing the stack", () => {
    const root = parseMarkdown("[a]: x\n".repeat(100_000) + "[a]");
    expect(renderHtml(root)).toBe('<p><a href="x">a</a></p>\n');
  });
});

describe("round trips with the writer", () => {
  test("write(read(write(doc))) is write(doc) for random documents", () => {
    const random = seeded(108);
    for (let run = 0; run < propertyRuns(); run++) {
      const written = toMarkdown(randomDoc(random), { ids: true });
      const read = fromMarkdown(written, schema);
      expect(read.ok, written).toBe(true);
      if (read.ok) expect(toMarkdown(read.value, { ids: true }), written).toBe(written);
    }
  }, 120_000);

  const pieces = [
    "a", "b c", " ", "\n", "\n\n", "*", "**", "_", "~~", "`", "``", "\\", "[", "]", "](u)", "](<u v>)", "[r]", "[r]: /u\n", "![i](s.png)", "<b>", "</b>", "<!-- c -->",
    "<http://x.y>", "&amp;", "&#42;", "- ", "1. ", "> ", "# ", "=\n", "---\n", "```\n", "    ", "\t", "| a | b |\n|---|:-:|\n| ", " |", "- [ ] ", "- [x] ", "  \n", "\\\n",
  ];

  test("write(read(markdown)) reads back to the same document for random Markdown", () => {
    const random = seeded(1108);
    for (let run = 0; run < propertyRuns(); run++) {
      const markdown = Array.from({ length: 1 + Math.floor(random() * 40) }, () => pieces[Math.floor(random() * pieces.length)]).join("");
      const first = fromMarkdown(markdown, schema);
      if (!first.ok) continue;
      const written = toMarkdown(first.value, { ids: true });
      const second = fromMarkdown(written, schema);
      expect(second.ok, written).toBe(true);
      if (second.ok) expect(toMarkdown(second.value, { ids: true }), `${JSON.stringify(markdown)} wrote ${JSON.stringify(written)}`).toBe(written);
    }
  }, 120_000);
});
