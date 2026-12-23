import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { checkLineNesting, countDelimiters, maxDelimiters, reviewSetAside, withoutInlineTags } from "../src/markdown/dense.ts";
import { parseInlines } from "../src/markdown/inline-parser.ts";
import { fromMarkdown, markdownWorkOf } from "../src/index.ts";
import { seeded } from "./random.ts";
import { schema } from "./schema.ts";

const pieces = [
  "a", " ", "\n", "\n\n", "*", "**", "_", "~", "~~", "~~~", "\\*", "\\_", "`", "``", "\\", "[", "]", "](u)", "<", ">", "<b>", "</b>", "<a b='*'>",
  "<!-- * -->", "<http://x_y>", "&ast;", "- ", "> ", "# ", "    ",
];

const randomMarkdown = (random: () => number, length: number): string =>
  Array.from({ length: 1 + Math.floor(random() * length) }, () => pieces[Math.floor(random() * pieces.length)]).join("");

describe("the emphasis cap", () => {
  // The writer counts with countDelimiters to decide when to write emphasis as tags instead.
  test("countDelimiters counts at least the delimiters the inline reader counts", () => {
    const random = seeded(11);
    for (let run = 0; run < propertyRuns(); run++) {
      const markdown = randomMarkdown(random, 60);
      const counted = parseInlines(markdown, { definitions: new Map() }).delimiterCount;
      expect(countDelimiters(markdown), markdown).toBeGreaterThanOrEqual(counted);
    }
  });

  test("past maxDelimiters in one paragraph, `*`, `_` and `~` read as text", () => {
    const over = "*a* ".repeat(maxDelimiters / 2) + "*b*";
    const result = fromMarkdown(over, schema);
    expect(result.ok && result.value.blocks[0]!.content).toEqual([{ text: over }]);
    const under = fromMarkdown("*a* ".repeat(maxDelimiters / 2 - 1) + "*b*", schema);
    expect(under.ok && under.value.blocks[0]!.content?.at(-1)).toEqual({ text: "b", marks: [{ type: "italic" }] });
  });
});

describe("line nesting", () => {
  test.each([26, 100])("checks a line of %i nested blockquote markers in linear time", (markers) => {
    const lines = [`${"> ".repeat(markers)}x`, `${"> ".repeat(markers)}<!-- x`, `${">".repeat(markers)} x`];
    for (const line of lines) checkLineNesting(line); // warm-up
    const { ms } = timeFastest(() => {
      for (const line of lines) checkLineNesting(line);
    });
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  test("more than maxDepth / 2 container markers on one line is too_deep", () => {
    expect(() => checkLineNesting("- ".repeat(101) + "x")).toThrow(expect.objectContaining({ failure: expect.objectContaining({ code: "too_deep" }) }));
  });
});

describe("the work estimate", () => {
  test("replaces each inline tag and autolink with a short stand-in and leaves the rest", () => {
    const standIn = "\uFFFC\uFFFC\uFFFC";
    expect(withoutInlineTags("a <b>c</b> <span data-x='1'>d <http://x> e<f")).toBe(`a ${standIn}c${standIn} ${standIn}d ${standIn} e<f`);
    expect(withoutInlineTags("a <a b=c>d</a> ![e](f '<g h=i>')")).toBe(`a ${standIn}d${standIn} ![e](f '${standIn}')`);
    expect(withoutInlineTags("no tags < here")).toBe("no tags < here");
  });

  test("finds tags in linear time among unclosed openers", () => {
    for (const unit of ["<a ", '<a b="', "<a b='", "</a ", "<http:"]) {
      const text = unit.repeat(Math.ceil(262_144 / unit.length)) + ">";
      withoutInlineTags(text);
      expect(timeFastest(() => withoutInlineTags(text)).ms, unit).toBeLessThan(timeBudgetMs());
    }
  });

  test("counts a paragraph of 8k inline tags within the default work limit", () => {
    expect(markdownWorkOf("<b>a".repeat(8_192))).toBeLessThan(120_000);
  });
});

describe("review markup", () => {
  test("a document without `{>>` needs nothing set aside", () => {
    const { prepareInline, tags } = reviewSetAside("a {++b++} c");
    expect(prepareInline).toBeUndefined();
    expect(tags.size).toBe(0);
  });

  test("each opener and closer is replaced by a stand-in that maps back to it", () => {
    const text = "a {==b==}{>>t:t1<<} c";
    const { prepareInline, tags } = reviewSetAside(text);
    expect(prepareInline!(text)).not.toContain("{==");
    expect([...tags.values()].map((tag) => tag.source)).toEqual(["{==", "==}{>>t:t1<<}"]);
  });
});
