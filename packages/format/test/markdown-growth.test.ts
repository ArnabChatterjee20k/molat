// Linear-work checks for the Markdown reader. Each counts the steps the reader takes at one size and
// at 8x that size (test-support/step-count.ts), so they hold on any machine, however loaded. They
// used to compare times, and those kept failing on CI: a read that builds a large tree is mostly
// allocation and garbage collection, which grow at their own pace (#687). The tests against
// timeBudgetMs() are in markdown-reader.test.ts and limits.test.ts. Each test ends with a macrotask
// break, so the worker reads Vitest's RPC replies (they time out after a minute of tests that never
// leave the microtask queue).
import { afterEach, describe, expect, test } from "vitest";
import { countSteps, type Growth, LINEAR_LIMIT, loadCounted, measureGrowth } from "../../../test-support/step-count.ts";

const { fromMarkdown, maxDelimiters, parseMarkdown, schema } = await loadCounted(async () => ({
  ...(await import("../src/index.ts")),
  ...(await import("../src/markdown/dense.ts")),
  ...(await import("../src/markdown/parse.ts")),
  ...(await import("./schema.ts")),
}));

// These tests measure the parser and the reader themselves, so they lift the work limit (markdown/work.ts).
const noWorkLimit = { maxWork: Number.POSITIVE_INFINITY };

/** `unit` repeated to `size` characters. */
const sized = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

/** How the steps of reading `large` grow over reading `small`, after checking that both end in no reader bug. */
const growth = (small: string, large: string, limit = LINEAR_LIMIT, options: { keepReviewMarks?: boolean } = {}): Growth => {
  const read = (markdown: string) => () => {
    const result = fromMarkdown(markdown, schema, { maxLength: large.length, ...noWorkLimit, ...options });
    expect(result.ok || result.error.code).not.toBe("unreadable");
  };
  return measureGrowth(read(small), read(large), limit);
};

/** Checks that `growth` came out under `limit`, with its numbers in the message. */
const expectLinear = (measured: Growth, limit = LINEAR_LIMIT): void => {
  expect(measured.ratio, measured.text).toBeLessThan(limit);
};

/** `count` open inline tags, each with its own mark (comments with distinct ids). */
const distinctOpens = (count: number): string =>
  Array.from({ length: count }, (_, i) => `<span data-mark="note" data-attrs='{"id":"c${i}"}'>`).join("");

afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

describe("the Markdown reader grows linearly", () => {
  // One paragraph (or one line) of each shape, 16 KB then 128 KB: 8x the input. Linear reading
  // takes about 8x the steps; quadratic reading takes 64x.
  test.each([
    "*_", "~a", "*a", "a_ ", "**a", "*a*_", "**b**a! ", "\\*a] ", "a!\n", "a <!-- ", "a <? ", "a <!A ", "a <![CDATA[ ", "<a ", "</a ", '<a b="', "<a b='",
    "<http:", "[a]", "[a][", "[a](", "[a](y(x)", "](", "[", "a]", "![", "[x]: <", "``a`", "&#", "prose, ",
  ])("one paragraph of %j grows linearly from 16 KB to 128 KB", (unit) => {
    expectLinear(growth(sized(unit, 16 * 1024), sized(unit, 128 * 1024)));
  });

  // Comments and suggestions on text (SPEC.md §9): spans, and what only looks like one.
  const suffix = "{>>s:s1 a:user:a<<}";
  test.each([
    "{++", "{>>", `++}${suffix}`, `{++x++}${suffix}`, "{==x==}{>>t:t1<<}", `{++x--}${suffix}`, `{++a{--b{==c++}${suffix}d--}${suffix}e==}{>>t:t1<<}`, "{++a++}{>>{>>", "{++x++}{>>s:s1 a:{xxxx<<}",
    `<!-- {++x++}${suffix}`, `*{++_x_++}${suffix}`,
  ])("one paragraph of %j grows linearly from 16 KB to 128 KB, with the marks kept and dropped", (unit) => {
    for (const keepReviewMarks of [true, false]) expectLinear(growth(sized(unit, 16 * 1024), sized(unit, 128 * 1024), LINEAR_LIMIT, { keepReviewMarks }));
  });

  test("spans nested past the depth limit grow linearly from 625 to 5000 deep", () => {
    const nested = (depth: number) => "{++".repeat(depth) + "x" + `++}${suffix}`.repeat(depth);
    expectLinear(growth(nested(625), nested(5_000), LINEAR_LIMIT, { keepReviewMarks: true }));
  });

  // Brackets are only looked up as links when the document defines one, so the shapes above never get there.
  test.each(["[a]", "[a][", "[a][]", "[a][x]", "[a", "a]", "[", "![a]", "[[a]](", "[x]", "\\[x]"])("one paragraph of %j after a link definition grows linearly from 16 KB to 128 KB", (unit) => {
    const defined = (size: number) => `[x]: /u\n\n${sized(unit, size)}`;
    expectLinear(growth(defined(16 * 1024), defined(128 * 1024)));
  });

  // Block shapes. The 99 markers open a chain of 198 blocks, then nine lines indented into its
  // deepest item walk every open container; the parser alone reads a chain on every line below.
  test.each(["a\n=\n", "- - x\n", `${"- ".repeat(99)}x\n${`${" ".repeat(198)}y\n`.repeat(9)}`, "- a\n  - b\n    - c\n", "- *a\n", "[a]: x\n", "> > x\n"])(
    "a document of %j blocks grows linearly from 64 KB to 512 KB",
    (unit) => {
      expectLinear(growth(sized(unit, 64 * 1024), sized(unit, 512 * 1024)));
    },
  );

  // A table of more than 20000 cells is too_large, so table rows stay at 8 KB to 64 KB (16k cells).
  test("a table of one-cell rows grows linearly from 8 KB to 64 KB", () => {
    expectLinear(growth(sized("|a|\n|-|\n", 8 * 1024), sized("|a|\n|-|\n", 64 * 1024)));
  });

  test("unclosed fallback openers grow linearly from 1250 to 10k", () => {
    const openers = (count: number) => "<!-- block:callout -->\n\n".repeat(count) + "last\n";
    expectLinear(growth(openers(1250), openers(10_000)));
  });

  test("fallback blocks nested past the limit grow linearly from 625 to 5000 deep", () => {
    const nested = (depth: number) => "<!-- block:callout -->\n".repeat(depth) + "x\n" + "<!-- /block:callout -->\n".repeat(depth);
    expectLinear(growth(nested(625), nested(5_000)));
    expect(fromMarkdown(nested(5_000), schema, noWorkLimit)).toMatchObject({ ok: false, error: { code: "too_deep" } });
  });

  test("8 unclosed comments, below the count that turns on escaping, cost a 256 KB paragraph no scan each", () => {
    // Each opener cost micromark (the reader before #108) one scan of the rest of the paragraph:
    // eight of those would double the steps.
    const prose = "lorem ipsum dolor sit amet. ".repeat(9000);
    expectLinear(growth("a b ".repeat(8) + prose, "a <!-- ".repeat(8) + prose, 1.5), 1.5);
  });

  // Open tags come on top of the size: they are as many at every size, so within it they would leave the text growing more than 8x.
  test.each([
    ["unclosed inline tags", (size: number) => sized("<b>a", size), "ok"],
    ["unclosed then unmatched closing inline tags", (size: number) => sized("<b>", size / 2) + sized("</i>", size / 2), "ok"],
    ["199 open inline tags, then text between unmatched closing tags", (size: number) => "<b>".repeat(199) + sized("a</i>", size), "ok"],
    ["199 distinct open inline tags, then text between unmatched closing tags", (size: number) => distinctOpens(199) + sized("a</i>", size), "ok"],
  ])("%s grow linearly from 16 KB to 128 KB, and 256 KB reads", (_, shape, outcome) => {
    expectLinear(growth(shape(16 * 1024), shape(128 * 1024)));
    const longest = shape(256 * 1024);
    const result = fromMarkdown(longest, schema, { ...noWorkLimit, maxLength: longest.length });
    expect(result.ok ? "ok" : result.error.code).toBe(outcome);
  });

  test("a flat dense paragraph of 256 KB reads (it is not too_deep)", () => {
    const result = fromMarkdown(sized("*_", 256 * 1024), schema, noWorkLimit);
    expect(result.ok || result.error).toBe(true);
  });
});

describe("the Markdown parser alone grows linearly", () => {
  const parse = (markdown: string) => () => parseMarkdown(markdown, { maxDelimiters });

  // A block, a table cell or an inline node every few characters.
  const shapes: [string, (size: number) => string][] = [
    ...["a\n=\n", "- - x\n", "- a\n  - b\n    - c\n", `${"- ".repeat(99)}x\n`].map(
      (unit): [string, (size: number) => string] => [`a document of ${JSON.stringify(unit)}`, (size) => sized(unit, size)],
    ),
    ["table rows of `*_`", (size) => "|a|\n|-|\n" + sized(`|${"*_".repeat(20)}|\n`, size)],
    ...["a  \n", "a\\\n", "[](", "`\n"].map((unit): [string, (size: number) => string] => [`one paragraph of ${JSON.stringify(unit)}`, (size) => sized(unit, size)]),
  ];
  test.each(shapes)("%s grows linearly from 128 KB to 1 MB", (_name, shape) => {
    expectLinear(measureGrowth(parse(shape(131_072)), parse(shape(1_048_576))));
  });

  // Extended autolinks (#648), which fromMarkdown leaves off. Whole units, so that the end of a
  // URL's path is always trimmed.
  test.each([["", "www.a_"], ["www.a.b/", ")"], ["www.a.b/", ")&a;."], ["", "a@b_"]])("extended autolinks in %j then %j grow linearly from 4 KB to 32 KB", (start, unit) => {
    const read = (size: number) => () => parseMarkdown(start + unit.repeat(Math.ceil(size / unit.length)), { maxDelimiters, hasAutolinkLiterals: true });
    expectLinear(measureGrowth(read(4096), read(32_768)));
  });

  // The marker chain above has the same 99 markers on every line at both sizes, so its growth can't
  // see a rescan of the line at every nesting level. Its steps against those of two markers a line can.
  test("a line of 99 nested list markers takes about the steps per character of a line of two", () => {
    const steps = (unit: string) => countSteps(parse(sized(unit, 131_072)));
    expect(steps(`${"- ".repeat(99)}x\n`) / steps("- - x\n")).toBeLessThan(1.5);
  });

  // A closer that finds no opener remembers where its search stopped, by position, so the next
  // closer of its kind stops there too, even after the delimiter there was paired and removed.
  test("emphasis closers whose stop point was paired away, with no delimiter cap, grow linearly from 117 KB to 937 KB", () => {
    const closers = (scale: number) => "~a ".repeat(37_500 * scale) + "_a* b_ ".repeat(625 * scale);
    expectLinear(measureGrowth(() => parseMarkdown(closers(1)), () => parseMarkdown(closers(8))));
  });
});
