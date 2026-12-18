// Linear-time checks for the Markdown reader at sizes too large for an absolute budget when
// micromark read Markdown: they compare times, so they hold on any machine. limits.test.ts times the same shapes
// at 8-16 KB against timeBudgetMs(). Kept in their own file so each file's synchronous run stays
// short; each test also ends with a macrotask break, so the worker reads Vitest's RPC replies (they
// time out after a minute of tests that never leave the microtask queue).
import { afterEach, describe, expect, test } from "vitest";
import { type Growth, LINEAR_LIMIT, measureGrowth } from "../../../test-support/growth.ts";
import { timeFastest } from "../../../test-support/time-budget.ts";
import { fromMarkdown } from "../src/index.ts";
import { schema } from "./schema.ts";

// These tests measure the parser and the reader themselves, so they lift the work limit (markdown/work.ts).
const noWorkLimit = { maxWork: Number.POSITIVE_INFINITY };

/** `unit` repeated to `size` characters. */
const sized = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

/** How long the fastest of three reads of `markdown` takes. */
const readMs = (markdown: string, maxLength: number): number => timeFastest(() => void fromMarkdown(markdown, schema, { maxLength, ...noWorkLimit })).ms;

/**
 * How reading `large` grows over reading `small` (see test-support/growth.ts), after checking that
 * both end in no reader bug. Assert with `expect(growth.ratio, growth.text)`, so a failure shows
 * both times and how many rounds ran.
 */
const growth = (small: string, large: string, limit = LINEAR_LIMIT): Growth => {
  for (const markdown of [small, large]) {
    const result = fromMarkdown(markdown, schema, { maxLength: large.length, ...noWorkLimit });
    expect(result.ok || result.error.code).not.toBe("unreadable");
  }
  const read = (markdown: string) => () => fromMarkdown(markdown, schema, { maxLength: large.length, ...noWorkLimit });
  return measureGrowth(read(small), read(large), { limit });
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
  // takes about 8x the time; quadratic reading takes 64x. At 32 KB to 256 KB one round of the
  // slowest shapes took up to 15 s on CI, which left no time for another round.
  test.each([
    "*_", "~a", "*a", "a_ ", "**a", "*a*_", "**b**a! ", "\\*a] ", "a!\n", "a <!-- ", "a <? ", "a <!A ", "a <![CDATA[ ", "<a ", "</a ", '<a b="', "<a b='",
    "<http:", "[a]", "[a][", "[a](", "[a](y(x)", "](", "[", "a]", "![", "[x]: <", "``a`", "&#", "prose, ",
  ])("one paragraph of %j grows linearly from 16 KB to 128 KB", (unit) => {
    expectLinear(growth(sized(unit, 16 * 1024), sized(unit, 128 * 1024)));
  });

  // Block shapes are measured from 64 KB to 512 KB. They make a block every few characters, and
  // from 8 KB to 64 KB the large read's tree outgrew the garbage collector's young generation while
  // the small one's didn't: the time per KB rose 2x between them, and `- *a` reached 20.9 of 16 on
  // CI (#686). From 64 KB on the time per KB levels off (8 to 10.5 locally). The 99 markers open a
  // chain of 198 blocks, then nine lines indented into its deepest item walk every open container;
  // markdown-reader.test.ts checks that a chain on every line grows linearly from 128 KB to 1 MB.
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

  test("8 unclosed comments, below the count that turns on escaping, cost a 256 KB paragraph a few extra reads at most", () => {
    // Each opener cost micromark (the reader before #108) one scan of the rest of the paragraph.
    const prose = "lorem ipsum dolor sit amet. ".repeat(9000);
    expectLinear(growth("a b ".repeat(8) + prose, "a <!-- ".repeat(8) + prose, 4), 4);
  });

  test.each([
    ["unclosed inline tags", (size: number) => sized("<b>a", size), "ok"],
    ["unclosed then unmatched closing inline tags", (size: number) => sized("<b>", size / 2) + sized("</i>", size / 2), "ok"],
    ["199 open inline tags, then text between unmatched closing tags", (size: number) => "<b>".repeat(199) + sized("a</i>", size - 597), "ok"],
    ["199 distinct open inline tags, then text between unmatched closing tags", (size: number) => distinctOpens(199) + sized("a</i>", size - distinctOpens(199).length), "ok"],
  ])("%s grow linearly from 16 KB to 128 KB, and 256 KB reads", (_, shape, outcome) => {
    // From 32 KB to 256 KB the large read's syntax tree (a node per tag and per text between)
    // outgrew the garbage collector's young generation and the ratio reached 15 of 16.
    expectLinear(growth(shape(16 * 1024), shape(128 * 1024)));
    const result = fromMarkdown(shape(256 * 1024), schema, noWorkLimit);
    expect(result.ok ? "ok" : result.error.code).toBe(outcome);
  });

  // The growth row above can't see per-run work that is constant but large (keying and sorting all
  // 199 marks for every run is 8x the time for 8x the input), so this compares the same 256 KB read
  // against one where the 199 tags all carry one mark. Each run sharing one marks array keeps the
  // two about equal; giving each run its own array of 199 marks makes the distinct read ~4x slower.
  test("256 KB of short runs under 199 distinct open inline tags reads about as fast as under 199 copies of one", () => {
    const size = 256 * 1024;
    const under = (opens: string) => opens + sized("a</i>", size - opens.length);
    const sameOpens = Array.from({ length: 199 }, () => `<span data-mark="note" data-attrs='{"id":"c0"}'>`).join("");
    const distinct = under(distinctOpens(199));
    const same = under(sameOpens.padEnd(distinctOpens(199).length, " "));
    fromMarkdown(distinct, schema, { maxLength: size, ...noWorkLimit }); // warm-up
    fromMarkdown(same, schema, { maxLength: size, ...noWorkLimit });
    const ratio = readMs(distinct, size) / Math.max(readMs(same, size), 1);
    expect(ratio).toBeLessThan(2);
  });

  test("a flat dense paragraph of 256 KB reads (it is not too_deep)", () => {
    const result = fromMarkdown(sized("*_", 256 * 1024), schema, noWorkLimit);
    expect(result.ok || result.error).toBe(true);
  });
});
