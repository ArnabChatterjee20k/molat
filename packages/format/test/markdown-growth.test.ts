// Linear-time checks for the Markdown reader at sizes where micromark is too slow for an absolute
// budget: they compare times, so they hold on any machine. limits.test.ts times the same shapes
// at 8-16 KB against timeBudgetMs(). Kept in their own file so each file's synchronous run stays
// short; each test also ends with a macrotask break, so the worker reads Vitest's RPC replies (they
// time out after a minute of tests that never leave the microtask queue).
import { afterEach, describe, expect, test } from "vitest";
import { timeFastest } from "../../../test-support/time-budget.ts";
import { fromMarkdown } from "../src/index.ts";
import { schema } from "./schema.ts";

// These tests measure micromark and the reader themselves, so they lift the work limit (markdown/work.ts).
const noWorkLimit = { maxWork: Number.POSITIVE_INFINITY };

/** `unit` repeated to `size` characters. */
const sized = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

/** How long the fastest of five reads of `markdown` takes, checking it ends in no reader bug. */
const readMs = (markdown: string, maxLength: number): number => {
  const { ms, value: result } = timeFastest(() => fromMarkdown(markdown, schema, { maxLength, maxWork: Number.POSITIVE_INFINITY }), 5);
  expect(result.ok || result.error.code).not.toBe("unreadable");
  return ms;
};

/**
 * How much longer reading `large` takes than reading `small`. `small` is read once to warm up;
 * each size then counts as the fastest of five reads, so one slow run on a busy machine can't
 * move the ratio, while work that grows faster than the input is slow on every run.
 */
const growth = (small: string, large: string): number => {
  fromMarkdown(small, schema, { maxLength: large.length, maxWork: Number.POSITIVE_INFINITY });
  return readMs(large, large.length) / Math.max(readMs(small, large.length), 1);
};

/** `count` open inline tags, each with its own mark (comments with distinct ids). */
const distinctOpens = (count: number): string =>
  Array.from({ length: count }, (_, i) => `<span data-mark="note" data-attrs='{"id":"c${i}"}'>`).join("");

afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

describe("the Markdown reader grows linearly", () => {
  // One paragraph (or one line) of each shape, 32 KB then 256 KB: 8x the input. Linear reading
  // takes about 8x the time; quadratic reading takes 64x.
  test.each([
    "*_", "~a", "*a", "a_ ", "**a", "*a*_", "**b**a! ", "\\*a] ", "a!\n", "a <!-- ", "a <? ", "a <!A ", "a <![CDATA[ ", "<a ", "</a ", '<a b="', "<a b='",
    "<http:", "[a]", "[a][", "[a](", "[a](y(x)", "](", "[", "a]", "![", "[x]: <", "``a`", "&#", "prose, ",
  ])("one paragraph of %j grows linearly from 32 KB to 256 KB", (unit) => {
    expect(growth(sized(unit, 32 * 1024), sized(unit, 256 * 1024))).toBeLessThan(16);
  });

  // Block shapes cost more per character in micromark, so they are measured from 8 KB to 64 KB.
  test.each(["a\n=\n", "- - x\n", `${"- ".repeat(99)}x\n`, "- a\n  - b\n    - c\n", "- *a\n", "|a|\n|-|\n", "[a]: x\n", "> > x\n"])(
    "a document of %j blocks grows linearly from 8 KB to 64 KB",
    (unit) => {
      expect(growth(sized(unit, 8 * 1024), sized(unit, 64 * 1024))).toBeLessThan(16);
    },
  );

  test("unclosed fallback openers grow linearly from 1250 to 10k", () => {
    const openers = (count: number) => "<!-- block:callout -->\n\n".repeat(count) + "last\n";
    expect(growth(openers(1250), openers(10_000))).toBeLessThan(16);
  });

  test("fallback blocks nested past the limit grow linearly from 625 to 5000 deep", () => {
    const nested = (depth: number) => "<!-- block:callout -->\n".repeat(depth) + "x\n" + "<!-- /block:callout -->\n".repeat(depth);
    expect(growth(nested(625), nested(5_000))).toBeLessThan(16);
    expect(fromMarkdown(nested(5_000), schema, noWorkLimit)).toMatchObject({ ok: false, error: { code: "too_deep" } });
  });

  test("8 unclosed comments, below the count that turns on escaping, cost a 256 KB paragraph a few extra reads at most", () => {
    // Each opener costs micromark one scan of the rest of the paragraph.
    const prose = "lorem ipsum dolor sit amet. ".repeat(9000);
    expect(growth("a b ".repeat(8) + prose, "a <!-- ".repeat(8) + prose)).toBeLessThan(4);
  });

  test.each([
    ["unclosed inline tags", (size: number) => sized("<b>a", size), "ok"],
    ["unclosed then unmatched closing inline tags", (size: number) => sized("<b>", size / 2) + sized("</i>", size / 2), "ok"],
    ["199 open inline tags, then text between unmatched closing tags", (size: number) => "<b>".repeat(199) + sized("a</i>", size - 597), "ok"],
    ["199 distinct open inline tags, then text between unmatched closing tags", (size: number) => distinctOpens(199) + sized("a</i>", size - distinctOpens(199).length), "ok"],
  ])("%s grow linearly from 32 KB to 256 KB", (_, shape, outcome) => {
    expect(growth(shape(32 * 1024), shape(256 * 1024))).toBeLessThan(16);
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
