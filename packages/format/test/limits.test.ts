import { DomHandler } from "domhandler";
import { afterEach, describe, expect, test, vi } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import type { Block } from "@molat/engine";
import { fromHTML, fromMarkdown, toMarkdown, validateDoc } from "../src/index.ts";
import { block, doc, p, t, unwrap } from "./docs.ts";
import { countingIds, schema } from "./schema.ts";

const budget = timeBudgetMs();
/** Lifts the work limit (markdown/work.ts), for tests that time the read itself. */
const noWorkLimit = { maxWork: Number.POSITIVE_INFINITY };

// The reads are synchronous, so vitest's worker only gets back to its event loop (and its RPC to
// the runner, which times out after a minute) between tests. Yield once after each test.
afterEach(() => new Promise<void>((resolve) => setImmediate(resolve)));

/**
 * Times a read after one warm-up run of the same read, so JIT compilation isn't counted. The
 * fastest of three timed runs is kept, so a garbage collection or a busy CI runner in one doesn't fail it.
 */
const timed = <T>(read: () => T): { result: T; ms: number } => {
  read();
  const { ms, value } = timeFastest(read);
  return { result: value, ms };
};

describe("readers stay linear and never throw on hostile input", () => {
  // 16 KB of openers; markdown-growth.test.ts checks 10k of them grow linearly.
  test("700 unclosed fallback openers read within budget, each as its own block", () => {
    const { result, ms } = timed(() => fromMarkdown("<!-- block:callout -->\n\n".repeat(700) + "last\n", schema));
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
    const markdown = "<!-- block:callout -->\n".repeat(350) + "x\n" + "<!-- /block:callout -->\n".repeat(350);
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
    const result = validateDoc({ blocks: [{ id: "a", type: "embed", attrs: { url: "https://x", deep } }, { id: "b", type: "paragraph", content: [{ text: "x", marks: [{ type: "note", attrs: { id: cyclic } }] }] }] }, schema);
    const codes = result.ok ? [] : (result.error.details!.problems as { path: string; code: string }[]).map((p) => `${p.path} ${p.code}`);
    // Both nest past the engine's limit on the whole document, which is checked first.
    expect(codes).toEqual([" too_deep"]);
  });

  test("validateDoc is linear in the marks on one run, known and unknown", () => {
    const unknown = Array.from({ length: 20_000 }, (_, i) => ({ type: `m${i}` }));
    const links = Array.from({ length: 6_000 }, (_, i) => ({ type: "note", attrs: { id: `c${i}` } }));
    const withRepeats = Array.from({ length: 20_000 }, (_, i) => ({ type: i % 2 ? "bold" : `m${i % 50}` }));
    for (const marks of [unknown, links, withRepeats]) {
      const d = { blocks: [{ id: "a", type: "paragraph", content: [{ text: "x", marks }] }] };
      expect(JSON.stringify(d).length).toBeGreaterThan(150_000);
      const { result, ms } = timed(() => validateDoc(d, schema));
      expect(ms).toBeLessThan(budget);
      expect(result.ok).toBe(marks !== withRepeats);
    }
  });

  test("validateDoc reports a too-deep document instead of overflowing", () => {
    let block: Record<string, unknown> = { id: "p", type: "paragraph", content: [] };
    for (let i = 0; i < 20_000; i++) block = { id: `q${i}`, type: "blockquote", children: [block] };
    const result = validateDoc({ blocks: [block] }, schema);
    expect(result.ok ? [] : (result.error.details!.problems as { code: string }[]).map((p) => p.code)).toContain("too_deep");
  });
});

describe("maxWork for HTML", () => {
  const read = (html: string, maxWork: number) => fromHTML(html, schema, { maxWork, maxLength: 20_000_000 });

  test.each([
    ["", 21],
    ["<p", 22],
    ["<p a b", 22],
    ["<p a='1' b/>", 24],
    ["</b", 21],
    ["</br>", 22],
    ["<!-- a b", 22],
    ["<br><hr/>", 23],
    ["<p>a<p>b", 25],
    ["<script>a < b</script>", 23],
    ["<b a b c d>".repeat(3), 39],
  ])("takes no more than it counts, also when the parsing is counted before the tree is made: %j", (tail, needed) => {
    // Twenty empty elements hold twice as many tags as they are work, which is what makes a read count first.
    const html = "<b></b>".repeat(20) + "x" + tail;
    expect(read(html, needed).ok).toBe(true);
    expect(read(html, needed - 1)).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test("says too deep, not too large, when the nesting comes first", () => {
    expect(read("<div>".repeat(5000), 1000)).toMatchObject({ ok: false, error: { code: "too_deep" } });
  });

  test("counts elements, attributes, comments and pieces of text", () => {
    // One element, three attributes, one comment, one text.
    const html = '<p a="1" b c>x<!-- y --></p>';
    expect(read(html, 6).ok).toBe(true);
    expect(read(html, 5)).toMatchObject({ ok: false, error: { code: "too_large", details: { maxWork: 5 } } });
  });

  test("counts the marks around each element", () => {
    const html = `<p>${"<b><i><u>".repeat(5)}${"<s>x</s>".repeat(100)}`;
    expect(read(html, 1000)).toMatchObject({ ok: false, error: { code: "too_large" } });
    expect(read(html, 2000).ok).toBe(true);
  });

  test.each([
    ["marks inside marks", '<p><span data-mark="m"><b><i>x</i></b></span></p>', 9],
    ["a style that takes a mark off", '<p><b><span style="font-weight:normal"><i>x</i></span></b></p>', 7],
    ["a link in a link", '<p><a href="https://a.b"><a href="https://b.c"><i>x</i></a></a></p>', 8],
    ["a list", "<b><ul><li><i>x</i></li></ul></b>", 7],
    ["a table cell", "<b><table><tr><td><i>x</i></td></tr></table></b>", 8],
    ["what a table can't hold", "<b><table><i>x</i></table></b>", 5],
    ["an element left out", "<b><svg><i>x</i></svg></b>", 4],
    ["code", "<b><pre><i>x</i></pre></b>", 5],
    ["Word's list marker", "<b><!--[if !supportLists]--><i>x</i><!--[endif]--></b>", 5],
    ["an atom", '<b><span data-atom="mention"><i>x</i></span></b>', 6],
  ])("counts only the marks the reader copies: %s", (_, html, needed) => {
    expect(read(html, needed).ok).toBe(true);
    expect(read(html, needed - 1)).toMatchObject({ ok: false, error: { code: "too_large" } });
  });

  test.each([
    ["text", "<p>"],
    ["a list item", "<ul><li>"],
    ["a table cell", "<table><tr><td>"],
  ])("short runs under many marks in %s are refused before most of them are in the tree", (_, start) => {
    const added = vi.spyOn(DomHandler.prototype, "onopentag");
    const marks = Array.from({ length: 150 }, (_, i) => `<span data-mark="m${i}">`).join("");
    const runs = "<i>x</i>".repeat(20_000);
    const elementsOf = (html: string) => {
      added.mockClear();
      const { ok } = read(html, 100_000);
      return { ok, elements: added.mock.calls.length };
    };
    try {
      const all = elementsOf(start + runs);
      expect(all.ok).toBe(true);
      expect(all.elements).toBeGreaterThan(20_000);
      // Each run costs its element and text and the 150 marks around it, so 100,000 is reached within 700 of them.
      const refused = elementsOf(start + marks + runs);
      expect(refused.ok).toBe(false);
      expect(refused.elements).toBeLessThan(150 + 700);
    } finally {
      added.mockRestore();
    }
  });

  test("is not limited by default", () => {
    expect(fromHTML("<p>x</p>".repeat(20_000), schema).ok).toBe(true);
  });

  test.each([
    ["elements", "<b>x</b>".repeat(1_250_000)],
    ["comments", "<!--x-->".repeat(1_250_000)],
    ["attributes of one element", `<p ${"a b ".repeat(2_500_000)}`],
    ["short runs under many marks", `<p>${Array.from({ length: 190 }, (_, i) => `<span data-mark="m${i}">`).join("")}${"<i>x</i>".repeat(190_000)}`],
    ["table cells", `<table><tr>${"<td>x".repeat(2_000_000)}`],
  ])("stops within budget on 10 MB of %s", (_, html) => {
    const { result, ms } = timed(() => read(html, 400_000));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_large" } });
  });
});

describe("text and atoms under many marks", () => {
  const under = (count: number, pieces: string) => Array.from({ length: count }, (_, i) => `<span data-mark="m${i}">`).join("") + pieces;
  const pieces: [string, string][] = [
    ["text and line breaks", "x<br>".repeat(8_000)],
    ["images", 'x<img src="https://a.b/c.png">'.repeat(8_000)],
    ["mentions", `x<span data-atom="mention" data-attrs='{"id":"a"}'></span>`.repeat(8_000)],
    ["list items", "<ul><li>" + "x<li>".repeat(8_000)],
    ["elements written the same", '<i style="color:red">x</i>y'.repeat(4_000)],
    ["elements with a mark each", Array.from({ length: 2_500 }, (_, i) => `<span data-mark="q${i}">x</span>y`).join("")],
  ];
  test.each(pieces.flatMap(([name, html]) => [90, 150].map((count): [number, string, string] => [count, name, html])))("%i marks around %s read within budget", (count, _name, html) => {
    const { result, ms } = timed(() => fromHTML(under(count, html), schema, { maxLength: 1_000_000 }));
    expect(result.ok).toBe(true);
    expect(ms).toBeLessThan(budget);
  });

  test.each([
    ["line breaks", "x<br>"],
    ["mentions", `x<span data-atom="mention" data-attrs='{"id":"a"}'></span>`],
    ["formulas", "x $a$ "],
  ])("90 marks around 8,000 %s in Markdown read within budget", (_, piece) => {
    const { result, ms } = timed(() => fromMarkdown(under(90, piece.repeat(8_000)), schema, { maxLength: 1_000_000, ...noWorkLimit }));
    expect(result.ok).toBe(true);
    expect(ms).toBeLessThan(budget);
  });

  test("every piece keeps all its marks", () => {
    const result = fromHTML(under(90, "x<br><i>y</i><i>z</i>"), schema);
    const [text, lineBreak, italic] = result.ok ? result.value.blocks[0]!.content! : [];
    expect(text!.marks).toHaveLength(90);
    expect(lineBreak!.marks).toEqual(text!.marks);
    expect(italic).toMatchObject({ text: "yz" });
    expect(italic!.marks!.map((m) => m.type).sort()).toEqual([...text!.marks!.map((m) => m.type), "italic"].sort());
  });
});

/** `unit` repeated to exactly 16 KB. */
const kb16 = (unit: string): string => unit.repeat(Math.ceil(16_384 / unit.length)).slice(0, 16_384);
/**
 * `unit` repeated to exactly 8 KB, for block shapes: the parser spends several times more per
 * character on a line of containers than on text. markdown-growth.test.ts checks them to 64 KB.
 */
const kb8 = (unit: string): string => unit.repeat(Math.ceil(8_192 / unit.length)).slice(0, 8_192);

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
    ["setext headings", kb8("a\n=\n")],
    ["setext headings with blank lines", kb8("a\n=\n\n")],
    ["list items opening a list", kb8("- - x\n")],
    ["lines of 16 nested list markers", kb8(`${"- ".repeat(16)}x\n`)],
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
    ["indented nested lists", kb8("- a\n  - b\n    - c\n      - d\n")],
    ["reference-like brackets", kb16("[a][")],
    ["[ and ](", kb16("[a](")],
    ["brackets", kb16("[")],
    ["image openers", kb16("![")],
    ["backtick runs", kb16("``a`")],
    ["< tag openers", kb16("<a ")],
    ["< autolink openers", kb16("<http:")],
    ["table with 2000 columns", `|${"a|".repeat(2000)}\n|${"-|".repeat(2000)}\n|${"b|".repeat(2000)}\n`],
    ["> chains", Array.from({ length: 150 }, (_, i) => `${">".repeat(i)} x`).join("\n")],
    ["list items starting with *", kb8("- *a\n")],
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
    const markdown = `${"*a* ".repeat(600)}\`*_~\` [l](http://x/a_b) <span data-mark="note" data-attrs="{&quot;id&quot;:1}">c_d</span> snake_case\n\n*kept*\n`;
    const blocks = unwrap(fromMarkdown(markdown, schema, { createId: countingIds() })).blocks;
    expect(blocks[0]!.content).toEqual([
      t(`${"*a* ".repeat(600)}`),
      t("*_~", "code"),
      t(" "),
      t("l", { type: "link", attrs: { href: "http://x/a_b" } }),
      t(" "),
      t("c_d", { type: "note", attrs: { id: 1 } }),
      t(" snake_case"),
    ]);
    expect(blocks[1]!.content).toEqual([t("kept", "italic")]);
  });

  test("the writer keeps a paragraph or table row it writes under the delimiter cap, so it reads back exactly", () => {
    const runs = Array.from({ length: 600 }, (_, i) => [t(`b${i}`, "bold"), t(" snake_case ")]).flat();
    // 300 cells of 4 delimiters each: no cell is over the cap, but the row is.
    const columnIds = Array.from({ length: 300 }, (_, i) => `col${i}`);
    const cell = (i: number, content: Block) => block("table_cell", [content], { column: columnIds[i]! });
    const header = block("table_row", columnIds.map((_, i) => cell(i, i < 2 ? p(t("h")) : p())), { header: true });
    const body = block("table_row", columnIds.map((_, i) => cell(i, p(t(`x${i}`, "italic"), t(" a_b"), t("s", "strike")))));
    const d = doc(p(...runs), block("table", [...columnIds.map((id): Block => ({ id, type: "table_column" })), header, body]));
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown).toContain("<strong>b0</strong>");
    expect(fromMarkdown(markdown, schema)).toEqual({ ok: true, value: d });
  });

  test("openers that can't close or form a link read as text; closed HTML, links, references, code and tasks are kept", () => {
    const loose = "a <!-- b <? c <!D e <![CDATA[ f <g h [i] [j][k] l] [m ";
    const brackets = "[i] [j][k] l] [m ".repeat(8);
    const kept = '<!-- c --> <span data-mark="note" data-attrs="{&quot;id&quot;:1}">x_y</span> [l](http://a_b) [r] `[code] <!--` <http://x>';
    const markdown = `- [ ] task\n\n${loose.repeat(8)}\n\n${brackets}${kept}\n\n[r]: /u\n`;
    const blocks = unwrap(fromMarkdown(markdown, schema, { createId: countingIds() })).blocks;
    expect(blocks[0]).toMatchObject({ type: "task_list" });
    expect(blocks[1]!.content).toEqual([t(loose.repeat(8).trimEnd())]);
    expect(blocks[2]!.content).toEqual([
      t(`${brackets} `),
      t("x_y", { type: "note", attrs: { id: 1 } }),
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

/** `unit` repeated to exactly 256 KiB, the default maxLength. */
const kb256 = (unit: string): string => unit.repeat(Math.ceil(262_144 / unit.length)).slice(0, 262_144);

describe("inline HTML, pasted CSS and Word lists read in linear time and within maxDepth", () => {
  // These measure the read itself, so they lift the work limit (markdown/work.ts), which turns
  // most of these inputs away at 256 KB; limits are tested above. Each inline tag is parsed as HTML,
  // which costs more than Markdown text, so the unclosed tags are timed at 128 KB (about 90 ms
  // locally) and the rest at 256 KB (about 50 ms). markdown-growth.test.ts checks they grow linearly.
  test("128 KB of unclosed inline tags in one Markdown paragraph reads within budget", () => {
    const { result, ms } = timed(() => fromMarkdown("<b>a".repeat(32_768), schema, noWorkLimit));
    expect(ms).toBeLessThan(budget);
    expect(result.ok && result.value.blocks[0]!.content).toEqual([t("a".repeat(32_768), "bold")]);
  });

  test("256 KB of unclosed inline tags then unmatched closing tags reads within budget", () => {
    const { result, ms } = timed(() => fromMarkdown("<b>".repeat(32_768) + "</i>".repeat(32_768), schema, noWorkLimit));
    expect(ms).toBeLessThan(budget);
    expect(result.ok).toBe(true);
  });

  test("text after the most open inline tags allowed, with unmatched closing tags between, reads within budget", () => {
    const markdown = "<b>".repeat(199) + "a</i>".repeat(52_000);
    const { result, ms } = timed(() => fromMarkdown(markdown, schema, noWorkLimit));
    expect(ms).toBeLessThan(budget);
    expect(result.ok && result.value.blocks[0]!.content).toEqual([t("a".repeat(52_000), "bold")]);
  });

  test("past 200 open inline tags, further opens are ignored instead of failing the read", () => {
    const opens = Array.from({ length: 201 }, (_, i) => `<span data-mark="note" data-attrs='{"id":"c${i}"}'>`).join("");
    const result = unwrap(fromMarkdown(`${opens}a`, schema));
    const marks = result.blocks[0]!.content![0]!.marks ?? [];
    expect(marks).toHaveLength(200);
    expect(marks.some((m) => m.attrs?.id === "c200")).toBe(false);
  });

  test.each([
    ["201 void <source> tags", "Video " + "<source src=a.mp4> x ".repeat(201)],
    ["201 self-closed <u/> tags", "a " + "<u/> b ".repeat(201)],
    ["201 generics like Array<T>", "Types " + "Array<T> and ".repeat(201)],
  ])("%s in one paragraph read", (_, markdown) => {
    expect(fromMarkdown(markdown, schema).ok).toBe(true);
  });

  test("void and self-closed tags don't open a mark or count toward the cap", () => {
    const result = unwrap(fromMarkdown(`${"<b>".repeat(199)}<source src=a.mp4><u/>a`, schema));
    expect(result.blocks[0]!.content).toEqual([t("a", "bold")]);
  });

  // 199 distinct marks reach every short text run; each run must not re-key and sort all of them.
  const distinctOpens = (count: number): string =>
    Array.from({ length: count }, (_, i) => `<span data-mark="note" data-attrs='{"id":"c${i}"}'>`).join("");

  // Locally this reads in about 55 ms; giving each run its own array of the 199 marks makes it
  // several times slower, and also keying them per run slower still.
  test("256 KB of short runs under 199 distinct open inline tags reads within budget", () => {
    const opens = distinctOpens(199);
    const runs = Math.floor((262_144 - opens.length) / 5);
    const { result, ms } = timed(() => fromMarkdown(opens + "a</i>".repeat(runs), schema, noWorkLimit));
    expect(ms).toBeLessThan(budget);
    expect(result.ok && result.value.blocks[0]!.content?.length).toBe(1);
  });

  test("256 KB of pasted HTML: short runs under 190 distinct nested marks read within budget", () => {
    const opens = distinctOpens(190);
    const runs = Math.floor((262_144 - 7 - opens.length) / 8);
    const { result, ms } = timed(() => fromHTML(`<p>${opens}${"a<!---->".repeat(runs)}</p>`, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok && result.value.blocks[0]!.content?.length).toBe(1);
  });

  test.each(["rgb", "rgba", "hsl", "hsla"])("a pasted %s() color with a 256 KB number reads within budget", (fn) => {
    const prefix = `<span style="background-color: ${fn}(`;
    const suffix = 'x, 0%, 0%)">a</span>';
    const html = prefix + "1".repeat(262_144 - prefix.length - suffix.length) + suffix;
    const { result, ms } = timed(() => fromHTML(html, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok && result.value.blocks[0]!.content).toEqual([t("a")]);
  });

  test("256 KB of unclosed HTML elements is too_deep, found during the parse", () => {
    const { result, ms } = timed(() => fromHTML("<b>".repeat(87_381), schema));
    expect(ms).toBeLessThan(budget);
    expect(result).toMatchObject({ ok: false, error: { code: "too_deep" } });
  });

  // One shape per regex in src/html/read.ts and src/color.ts that runs on pasted text.
  test.each([
    ["data-block-id", kb256(" data-block-id ")],
    ["Word list markers", kb256("<!--[if !supportLists]--><!--[endif]-->")],
    ["Word list styles", kb256(`<p style="mso-list: l${"1".repeat(1000)} ">x</p>`)],
    ["one Word list style with a long level", `<p style="mso-list:l0 level${"1".repeat(262_000)}x">a</p>`],
    ["a long Word list marker", `<p style="mso-list:l0 level1"><!--[if !supportLists]-->${"(".repeat(262_000)}<!--[endif]-->a</p>`],
    ["whitespace runs", `<p>${kb256(" \u00a0\n")}</p>`],
    ["font weights", `<span style="font-weight:${"9".repeat(262_000)}x">a</span>`],
    ["font styles", `<span style="font-style:${"italic".repeat(43_000)}">a</span>`],
    ["text decorations", `<span style="text-decoration:${"nonex".repeat(52_000)}">a</span>`],
    ["font families", `<span style="font-family:${"couriers".repeat(32_000)}">a</span>`],
    ["code languages", `<pre class="${"lang-".repeat(52_000)}"><code>x</code></pre>`],
    ["image sizes", `<img src="http://x/a.png" width="${"1".repeat(262_000)}x">`],
    ["checkbox classes", `<ul><li class="${" checkbox".repeat(29_000)}">x</li></ul>`],
    ["style declarations", `<span style="${kb256("a:b;!important;")}">x</span>`],
    ["the background shorthand", `<span style="background:${kb256("a(")}">x</span>`],
    ["background tokens", `<span style="background:${kb256("rgb(a ")}">x</span>`],
    ["hex colors", `<span style="background-color:#${"f".repeat(262_000)}">x</span>`],
    ["hue units", `<span style="background-color:hsl(${"deg".repeat(87_000)}, 1%, 1%)">x</span>`],
    ["color argument separators", `<span style="background-color:rgb(${kb256(" ,/")})">x</span>`],
  ])("%s", (_, html) => {
    const { result, ms } = timed(() => fromHTML(html, schema, { maxLength: 300_000 }));
    expect(ms).toBeLessThan(budget);
    expect(result.ok || result.error.code).not.toBe("unreadable");
  });

  test("300 Word list levels read as a document validateDoc accepts, which round-trips through Markdown", () => {
    const html = Array.from({ length: 300 }, (_, i) => `<p style="mso-list:l0 level${i + 1}">x</p>`).join("");
    const result = fromHTML(html, schema);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(validateDoc(result.value, schema).ok).toBe(true);
    expect(fromMarkdown(toMarkdown(result.value, { ids: true }), schema)).toEqual(result);
  });

  test("6000 Word list levels read within budget, as a document validateDoc accepts", () => {
    const html = Array.from({ length: 6000 }, (_, i) => `<p style="mso-list:l0 level${i + 1}">x</p>`).join("");
    const { result, ms } = timed(() => fromHTML(html, schema));
    expect(ms).toBeLessThan(budget);
    expect(result.ok && validateDoc(result.value, schema).ok).toBe(true);
  });

  test.each([1000, 5000])("a fallback block attr nested %i deep is dropped, so validateDoc accepts the result", (depth) => {
    const markdown = `<!-- block:callout b:c1 {"tone":${"[".repeat(depth)}1${"]".repeat(depth)}} -->\nx\n<!-- /block:callout -->\n`;
    const result = fromMarkdown(markdown, schema);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.blocks[0]).toMatchObject({ id: "c1", type: "callout" });
    expect(result.value.blocks[0]!.attrs).toBeUndefined();
    expect(validateDoc(result.value, schema).ok).toBe(true);
  });

  test("an HTML data-attrs value nested 1000 deep is dropped", () => {
    const result = fromHTML(`<div data-type="callout" data-attrs='{"tone":${"[".repeat(1000)}1${"]".repeat(1000)}}'><p>x</p></div>`, schema);
    expect(result.ok && result.value.blocks[0]!.attrs).toBeUndefined();
    expect(result.ok && validateDoc(result.value, schema).ok).toBe(true);
  });
});

describe("fallback comments, data-extra and their JSON stay linear on hostile input", () => {
  // Read with a limit that lets them in. Markdown cases are 200 KB: parsing that much plain
  // Markdown already takes a good part of the budget; HTML cases are 300 KB.
  const options = { maxLength: 1 << 20, maxWork: Number.POSITIVE_INFINITY };
  const fill = (unit: string, length = 200_000): string => unit.repeat(Math.ceil(length / unit.length));
  const deepJson = (length: number): string => `{"a":${"[".repeat(length / 2)}${"]".repeat(length / 2)}}`;

  /** The read finishes within budget and gives a document or one of the package's own errors. */
  const expectBounded = (read: () => { ok: boolean; error?: { code: string } }): void => {
    const { result, ms } = timed(read);
    expect(ms).toBeLessThan(budget);
    expect(result.ok ? "ok" : result.error!.code).toMatch(/^(ok|too_deep)$/);
  };

  test.each([
    ["openers whose JSON never closes", fill(`<!-- block:x extra:{"a":[[{"b":"}]] -->\n\n`)],
    ["openers whose JSON string never closes", fill(`<!-- block:x {"a":"\\"}}} -->\n\n`)],
    ["one opener with JSON nested 50k deep, twice", `<!-- block:x text ${deepJson(100_000)} extra:${deepJson(100_000)} -->\nx\n<!-- /block:x -->\n`],
    ["text openers of many types, never closed", Array.from({ length: 8_000 }, (_, i) => `<!-- block:t${i} text -->\n`).join("\n")],
    ["closers with no opener", fill("<!-- /block:x -->\n\n")],
    ["openers nested in openers of another type", fill("<!-- block:a -->\n<!-- block:b -->\n", 100_000) + fill("<!-- /block:a -->\n", 100_000)],
    ["a quoted type that never ends", `<!-- block:"${"\\".repeat(200_000)} -->\n`],
    ["spaces where the opener's parts go", `<!-- block:x${" ".repeat(200_000)}{} -->\n`],
    ["unclosed data-extra spans in one paragraph", fill(`<span data-extra='{"k":"v"}'>a`)],
    ["data-extra spans holding deep JSON", fill(`<span data-extra='{"k":${"[".repeat(80)}1${"]".repeat(80)}}'>a</span>`)],
  ])("Markdown: %s", (_name, markdown) => {
    expectBounded(() => fromMarkdown(markdown, schema, options));
  });

  test.each([
    ["an element whose data-extra nests 150k deep", `<p data-block-id="p" data-extra='${deepJson(300_000)}'>x</p>`],
    ["many unknown typed blocks with data-extra", fill(`<div data-block-id="d" data-type="x" data-extra='{"a":1}'><p data-type="y" data-block-id="e">t</p></div>`, 300_000)],
    ["unclosed data-extra spans", fill(`<span data-extra='{"k":"v"}'>a`, 300_000)],
    ["data-extra values that are not JSON", fill(`<p data-block-id="p" data-extra='{"a":[[[[[['>x</p>`, 300_000)],
  ])("HTML: %s", (_name, html) => {
    expectBounded(() => fromHTML(html, schema, options));
  });
});

describe("reader errors say how to recover", () => {
  test("a createId that keeps repeating itself is the caller's error, not the input's", () => {
    const result = fromMarkdown("a\n\nb\n", schema, { createId: () => "same" });
    expect(result).toMatchObject({ ok: false, error: { code: "create_id_failed", fix: expect.stringContaining("createId") } });
  });
});
