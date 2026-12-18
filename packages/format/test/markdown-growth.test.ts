// Linear-time checks for the Markdown reader at sizes too large for an absolute budget when
// micromark read Markdown: they compare times, so they hold on any machine. limits.test.ts times the same shapes
// at 8-16 KB against timeBudgetMs(). Kept in their own file so each file's synchronous run stays
// short; each test also ends with a macrotask break, so the worker reads Vitest's RPC replies (they
// time out after a minute of tests that never leave the microtask queue).
import { afterEach, describe, expect, test } from "vitest";
import { timeFastest } from "../../../test-support/time-budget.ts";
import { fromMarkdown } from "../src/index.ts";
import { schema } from "./schema.ts";

// These tests measure the parser and the reader themselves, so they lift the work limit (markdown/work.ts).
const noWorkLimit = { maxWork: Number.POSITIVE_INFINITY };

/** `unit` repeated to `size` characters. */
const sized = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);

/**
 * How long the fastest of three reads of `markdown` takes, checking it ends in no reader bug. Each
 * read keeps only its outcome: keeping the document would leave the last read's blocks (tens of
 * thousands for the block shapes at 64 KB) for the garbage collector to trace during the next.
 */
const readMs = (markdown: string, maxLength: number): number => {
  const { ms, value: outcome } = timeFastest(() => {
    const result = fromMarkdown(markdown, schema, { maxLength, ...noWorkLimit });
    return result.ok || result.error.code;
  });
  expect(outcome).not.toBe("unreadable");
  return ms;
};

/** The most the time may grow for 8x the input: linear reading gives about 8x, quadratic about 64x. */
const LINEAR_LIMIT = 16;

/** How many rounds of measuring `growth` may take before it gives up on a noisy machine. */
const MAX_ROUNDS = 4;

/** How long `growth` may run before it starts no further round, so a test ends inside vitest's 15 s timeout. */
const ROUNDS_DEADLINE_MS = 12_000;

/**
 * How much longer reading `large` takes than reading `small`, as the fastest read of each seen so
 * far. `small` is read once to warm up. A round reads each size three times and keeps the fastest,
 * so a pause in one read cannot move the ratio. If a round still lands at or above `limit` (a CI
 * runner can slow every read of the large size at once; issue #538 saw 17 against 16), up to three
 * more rounds run and their fastest reads are kept, but no round starts when the time so far plus
 * the last round's would pass ROUNDS_DEADLINE_MS: the ratio so far is returned instead. Work that
 * grows faster than the input is slow in every round, so the ratio stays above the limit however
 * many rounds run; the extra rounds only happen when the first one fails, so a passing run costs
 * the same as before.
 */
const growth = (small: string, large: string, limit = LINEAR_LIMIT): number => {
  const start = performance.now();
  fromMarkdown(small, schema, { maxLength: large.length, ...noWorkLimit });
  let smallMs = Infinity;
  let largeMs = Infinity;
  let ratio = Infinity;
  let roundMs = 0;
  for (let round = 0; round < MAX_ROUNDS && ratio >= limit; round++) {
    if (round > 0 && performance.now() - start + roundMs > ROUNDS_DEADLINE_MS) break;
    const roundStart = performance.now();
    smallMs = Math.min(smallMs, readMs(small, large.length));
    largeMs = Math.min(largeMs, readMs(large, large.length));
    ratio = largeMs / Math.max(smallMs, 1);
    roundMs = performance.now() - roundStart;
  }
  return ratio;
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
    expect(growth(sized(unit, 16 * 1024), sized(unit, 128 * 1024))).toBeLessThan(LINEAR_LIMIT);
  });

  // Block shapes cost more per character, so they are measured from 8 KB to 64 KB. The 99 markers
  // open a chain of 198 blocks, then nine lines indented into its deepest item walk every open
  // container: a new chain on every line made about a block per character, and at 64 KB that
  // document outgrew the garbage collector's young generation, so the ratio measured the collector
  // (13 to 24 on a loaded machine) rather than the parser. markdown-reader.test.ts reads a chain
  // on every line at 1 MB within budget.
  test.each(["a\n=\n", "- - x\n", `${"- ".repeat(99)}x\n${`${" ".repeat(198)}y\n`.repeat(9)}`, "- a\n  - b\n    - c\n", "- *a\n", "|a|\n|-|\n", "[a]: x\n", "> > x\n"])(
    "a document of %j blocks grows linearly from 8 KB to 64 KB",
    (unit) => {
      expect(growth(sized(unit, 8 * 1024), sized(unit, 64 * 1024))).toBeLessThan(LINEAR_LIMIT);
    },
  );

  test("unclosed fallback openers grow linearly from 1250 to 10k", () => {
    const openers = (count: number) => "<!-- block:callout -->\n\n".repeat(count) + "last\n";
    expect(growth(openers(1250), openers(10_000))).toBeLessThan(LINEAR_LIMIT);
  });

  test("fallback blocks nested past the limit grow linearly from 625 to 5000 deep", () => {
    const nested = (depth: number) => "<!-- block:callout -->\n".repeat(depth) + "x\n" + "<!-- /block:callout -->\n".repeat(depth);
    expect(growth(nested(625), nested(5_000))).toBeLessThan(LINEAR_LIMIT);
    expect(fromMarkdown(nested(5_000), schema, noWorkLimit)).toMatchObject({ ok: false, error: { code: "too_deep" } });
  });

  test("8 unclosed comments, below the count that turns on escaping, cost a 256 KB paragraph a few extra reads at most", () => {
    // Each opener cost micromark (the reader before #108) one scan of the rest of the paragraph.
    const prose = "lorem ipsum dolor sit amet. ".repeat(9000);
    expect(growth("a b ".repeat(8) + prose, "a <!-- ".repeat(8) + prose, 4)).toBeLessThan(4);
  });

  test.each([
    ["unclosed inline tags", (size: number) => sized("<b>a", size), "ok"],
    ["unclosed then unmatched closing inline tags", (size: number) => sized("<b>", size / 2) + sized("</i>", size / 2), "ok"],
    ["199 open inline tags, then text between unmatched closing tags", (size: number) => "<b>".repeat(199) + sized("a</i>", size - 597), "ok"],
    ["199 distinct open inline tags, then text between unmatched closing tags", (size: number) => distinctOpens(199) + sized("a</i>", size - distinctOpens(199).length), "ok"],
  ])("%s grow linearly from 16 KB to 128 KB, and 256 KB reads", (_, shape, outcome) => {
    // From 32 KB to 256 KB the large read's syntax tree (a node per tag and per text between)
    // outgrew the garbage collector's young generation and the ratio reached 15 of 16.
    expect(growth(shape(16 * 1024), shape(128 * 1024))).toBeLessThan(LINEAR_LIMIT);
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
