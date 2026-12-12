import { afterEach, describe, expect, test } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown, toMarkdown, validateDoc } from "../src/index.ts";
import { block, doc, p, t, unwrap } from "./docs.ts";
import { countingIds, schema } from "./schema.ts";

const budget = timeBudgetMs();

// These reads are synchronous and the file runs for about a minute, so vitest's worker never gets
// back to its event loop and its RPC to the runner times out. Yield once after each test.
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

/**
 * Times a read after one warm-up run of the same read, so JIT compilation isn't counted. The
 * faster of two timed runs is kept, so a garbage collection or a busy CI runner in one doesn't fail it.
 */
const timed = <T>(read: () => T): { result: T; ms: number } => {
  read();
  let ms = Number.POSITIVE_INFINITY;
  let result!: T;
  for (let run = 0; run < 2; run++) {
    const start = performance.now();
    result = read();
    ms = Math.min(ms, performance.now() - start);
  }
  return { result, ms };
};

describe("readers stay linear and never throw on hostile input", () => {
  test("10k unclosed fallback openers read in under 500 ms, each as its own block", () => {
    const { result, ms } = timed(() => fromMarkdown("<!-- block:callout -->\n\n".repeat(10_000) + "last\n", schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.blocks.at(-1)).toMatchObject({ type: "paragraph", content: [{ text: "last" }] });
  });

  test("an unclosed opener does not swallow the blocks after it", () => {
    const result = fromMarkdown("<!-- block:callout -->\n\nafter\n", schema);
    // Read as a self-closing fallback block.
    expect(result.ok && result.value.blocks.map((b) => b.type)).toEqual(["callout", "paragraph"]);
  });

  test("fallback blocks nested past the limit are an error, not a crash", () => {
    const markdown = "<!-- block:callout -->\n".repeat(5_000) + "x\n" + "<!-- /block:callout -->\n".repeat(5_000);
    const { result, ms } = timed(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_deep" } });
  });

  test("Markdown nested past the limit is an error, not a crash", () => {
    const result = fromMarkdown(`${">".repeat(2_000)} x\n`, schema);
    expect(result).toMatchObject({ ok: false, error: { code: "too_deep" } });
  });

  test("20k nested spans in HTML are an error, not a crash", () => {
    const { result, ms } = timed(() => fromHTML("<span>".repeat(20_000) + "<p>x</p>", schema));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_deep" } });
  });

  test("validateDoc reports deeply nested or cyclic attr values instead of overflowing", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 20_000; i++) deep = [deep];
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const result = validateDoc({ blocks: [{ id: "a", type: "embed", attrs: { url: "https://x", deep } }, { id: "b", type: "paragraph", content: [{ text: "x", marks: [{ type: "comment", attrs: { id: cyclic } }] }] }] }, schema);
    const codes = result.ok ? [] : (result.error.details!.problems as { path: string; code: string }[]).map((p) => `${p.path} ${p.code}`);
    expect(codes).toContain("blocks[1].content[0].marks[0].attrs.id invalid_attr");
    expect(codes.some((c) => c.startsWith("blocks[0].attrs.deep"))).toBe(true);
  });

  test("validateDoc reports a too-deep document instead of overflowing", () => {
    let block: Record<string, unknown> = { id: "p", type: "paragraph", content: [] };
    for (let i = 0; i < 20_000; i++) block = { id: `q${i}`, type: "blockquote", children: [block] };
    const result = validateDoc({ blocks: [block] }, schema);
    expect(result.ok ? [] : (result.error.details!.problems as { code: string }[]).map((p) => p.code)).toContain("too_deep");
  });
});

/** `unit` repeated to exactly 16 KB. */
const kb16 = (unit: string): string => unit.repeat(Math.ceil(16_384 / unit.length)).slice(0, 16_384);

describe("Markdown the parser is slow on reads in linear time", () => {
  // Inputs from the PR #10 reviews plus other shapes that were super-linear in micromark.
  test.each([
    ["unpaired * and _", kb16("*_")],
    ["~a", kb16("~a")],
    ["*a", kb16("*a")],
    ["a_ ", kb16("a_ ")],
    ["**a", kb16("**a")],
    ["*a*_", kb16("*a*_")],
    ["*_ in one table cell", `| a | b |\n|---|---|\n| ${kb16("*_")} | x |\n`],
    ["paragraphs of 1000 delimiters", kb16(`${"*_".repeat(500)}\n\n`)],
    ["setext headings", kb16("a\n=\n")],
    ["setext headings with blank lines", kb16("a\n=\n\n")],
    ["list items opening a list", kb16("- - x\n")],
    ["lines of 16 nested list markers", kb16(`${"- ".repeat(16)}x\n`)],
    // Indented four spaces, these are lazy continuation lines of one paragraph, not list items.
    ["indented list-like lines continuing one paragraph", `a\n${kb16(`    - ${"*_".repeat(499)}\n`)}`],
    ["unclosed inline comments", kb16("a <!-- ")],
    ["unclosed instructions", kb16("a <? ")],
    ["unclosed declarations", kb16("a <!A ")],
    ["unclosed CDATA", kb16("a <![CDATA[ ")],
    ["unclosed tags", kb16("<a ")],
    ["unclosed attribute values", kb16('<a b="')],
    ["bracket pairs that are not links", kb16("[a]")],
    ["unclosed definition destinations", kb16("[x]: <")],
    ["indented nested lists", kb16("- a\n  - b\n    - c\n      - d\n")],
    ["reference-like brackets", kb16("[a][")],
    ["[ and ](", kb16("[a](")],
    ["brackets", kb16("[")],
    ["image openers", kb16("![")],
    ["backtick runs", kb16("``a`")],
    ["< tag openers", kb16("<a ")],
    ["< autolink openers", kb16("<http:")],
    ["table with 2000 columns", `|${"a|".repeat(2000)}\n|${"-|".repeat(2000)}\n|${"b|".repeat(2000)}\n`],
    ["> chains", Array.from({ length: 150 }, (_, i) => `${">".repeat(i)} x`).join("\n")],
    ["list items starting with *", kb16("- *a\n")],
    ["blockquoted list items past a dense paragraph", `a\n${kb16(`> - ${"*_".repeat(499)}\n`)}`],
    ["strong runs between punctuated text", kb16("**b**a! ")],
    ["escapes between text and brackets", kb16("\\*a] ")],
    ["punctuated lines of one paragraph", kb16("a!\n")],
    ["definitions", kb16("[a]: x\n")],
    ["nested parentheses after brackets", kb16("[a](y(x)")],
    ["unclosed single-quoted attributes", kb16("<a b='")],
  ])("%s", (_, markdown) => {
    const { result, ms } = timed(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok || result.error.code).not.toBe("unreadable");
  });

  /** `unit` repeated to `size` characters. */
  const sized = (unit: string, size: number): string => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  /** How much longer reading `unit` repeated to `large` takes than to `small`, after a warm-up. */
  const growth = (unit: string, small: number, large: number): number => {
    const read = (size: number) => fromMarkdown(sized(unit, size), schema, { maxLength: large });
    read(small);
    let start = performance.now();
    read(small);
    const smallMs = performance.now() - start;
    start = performance.now();
    const result = read(large);
    expect(result.ok || result.error.code).not.toBe("unreadable");
    return (performance.now() - start) / Math.max(smallMs, 1);
  };

  // One paragraph (or one line) of each shape, 32 KB then 256 KB: 8x the input. Linear reading
  // takes about 8x the time; quadratic reading takes 64x.
  test.each([
    "*_", "~a", "*a", "a_ ", "**a", "*a*_", "**b**a! ", "\\*a] ", "a!\n", "a <!-- ", "a <? ", "a <!A ", "a <![CDATA[ ", "<a ", "</a ", '<a b="', "<a b='",
    "<http:", "[a]", "[a][", "[a](", "[a](y(x)", "](", "[", "a]", "![", "[x]: <", "``a`", "&#", "prose, ",
  ])("one paragraph of %j grows linearly from 32 KB to 256 KB", (unit) => {
    expect(growth(unit, 32 * 1024, 256 * 1024)).toBeLessThan(16);
  });

  // Block shapes cost more per character in micromark, so they are measured from 8 KB to 64 KB.
  test.each(["a\n=\n", "- - x\n", `${"- ".repeat(99)}x\n`, "- a\n  - b\n    - c\n", "- *a\n", "|a|\n|-|\n", "[a]: x\n", "> > x\n"])(
    "a document of %j blocks grows linearly from 8 KB to 64 KB",
    (unit) => {
      expect(growth(unit, 8 * 1024, 64 * 1024)).toBeLessThan(16);
    },
  );

  test("lines of many nested blockquote markers read in linear time", () => {
    const { result, ms } = timed(() => fromMarkdown(`${"> ".repeat(28)}x\n`, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
  });

  test("a line opening more than maxDepth / 2 containers is too_deep, found before parsing", () => {
    const { result, ms } = timed(() => fromMarkdown(`${"- ".repeat(8_000)}x`, schema));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_deep" } });
    expect(fromMarkdown(`${"> ".repeat(101)}x`, schema)).toMatchObject({ ok: false, error: { code: "too_deep" } });
    expect(fromMarkdown(`${"> ".repeat(100)}x`, schema).ok).toBe(true);
  });

  test("past 1000 delimiters, a paragraph's * _ ~ read as text; code, URLs and HTML in it are kept", () => {
    const markdown = `${"*a* ".repeat(600)}\`*_~\` [l](http://x/a_b) <span data-mark="comment">c_d</span> snake_case\n\n*kept*\n`;
    const blocks = unwrap(fromMarkdown(markdown, schema, { createId: countingIds() })).blocks;
    expect(blocks[0]!.content).toEqual([
      t(`${"*a* ".repeat(600)}`),
      t("*_~", "code"),
      t(" "),
      t("l", { type: "link", attrs: { href: "http://x/a_b" } }),
      t(" "),
      t("c_d", "comment"),
      t(" snake_case"),
    ]);
    expect(blocks[1]!.content).toEqual([t("kept", "italic")]);
  });

  test("the writer keeps a paragraph or table row it writes under the delimiter cap, so it reads back exactly", () => {
    const runs = Array.from({ length: 600 }, (_, i) => [t(`b${i}`, "bold"), t(" snake_case ")]).flat();
    // 300 cells of 4 delimiters each: no cell is over the cap, but the row is.
    const cell = (i: number) => block("table_cell", [p(t(`x${i}`, "italic"), t(" a_b"), t("s", "strike"))]);
    const header = block("table_row", [0, 1].map(() => block("table_header", [p(t("h"))])).concat(Array.from({ length: 298 }, () => block("table_header", [p()]))));
    const d = doc(p(...runs), block("table", [header, block("table_row", Array.from({ length: 300 }, (_, i) => cell(i)))]));
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown).toContain("<strong>b0</strong>");
    expect(fromMarkdown(markdown, schema)).toEqual({ ok: true, value: d });
  });

  test("a 256 KB paragraph that opens with a few unclosed comments reads within budget", () => {
    // Below the count that turns on escaping, each opener still costs micromark one scan of the paragraph.
    const markdown = "a <!-- ".repeat(8) + "lorem ipsum dolor sit amet. ".repeat(9000);
    const { result, ms } = timed(() => fromMarkdown(markdown, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
  });

  test("a flat dense paragraph of 256 KB reads (it is not too_deep)", () => {
    const result = fromMarkdown(kb16("*_").repeat(16), schema);
    expect(result.ok || result.error).toBe(true);
  });

  test("openers that can't close or form a link read as text; closed HTML, links, references, code and tasks are kept", () => {
    const loose = "a <!-- b <? c <!D e <![CDATA[ f <g h [i] [j][k] l] [m ";
    const brackets = "[i] [j][k] l] [m ".repeat(8);
    const kept = '<!-- c --> <span data-mark="comment">x_y</span> [l](http://a_b) [r] `[code] <!--` <http://x>';
    const markdown = `- [ ] task\n\n${loose.repeat(8)}\n\n${brackets}${kept}\n\n[r]: /u\n`;
    const blocks = unwrap(fromMarkdown(markdown, schema, { createId: countingIds() })).blocks;
    expect(blocks[0]).toMatchObject({ type: "task_list" });
    expect(blocks[1]!.content).toEqual([t(loose.repeat(8).trimEnd())]);
    expect(blocks[2]!.content).toEqual([
      t(`${brackets} `),
      t("x_y", "comment"),
      t(" "),
      t("l", { type: "link", attrs: { href: "http://a_b" } }),
      t(" "),
      t("r", { type: "link", attrs: { href: "/u" } }),
      t(" "),
      t("[code] <!--", "code"),
      t(" "),
      t("http://x", { type: "link", attrs: { href: "http://x" } }),
    ]);
  });

  test("the default maxLength is 256 KiB", () => {
    expect(fromMarkdown("x".repeat(256 * 1024 + 1), schema)).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test("maxLength: longer input is too_large, for both readers", () => {
    expect(fromMarkdown("x".repeat(11), schema, { maxLength: 10 })).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(fromHTML(`<p>${"x".repeat(11)}</p>`, schema, { maxLength: 10 })).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(fromMarkdown("x".repeat(10), schema, { maxLength: 10 }).ok).toBe(true);
  });
});

describe("reader errors say how to recover", () => {
  test("a createId that keeps repeating itself is the caller's error, not the input's", () => {
    const result = fromMarkdown("a\n\nb\n", schema, { createId: () => "same" });
    expect(result).toMatchObject({ ok: false, error: { code: "create_id_failed", fix: expect.stringContaining("createId") } });
  });
});
