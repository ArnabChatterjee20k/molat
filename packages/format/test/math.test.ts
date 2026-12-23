import { defaultSchema } from "@molat/engine";
import type { Block, Inline, SchemaSpec } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createMarkdownStreamReader, fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { doc, li, p, t, ul, unwrap } from "./docs.ts";
import { randomDoc, seeded } from "./random.ts";
import { schema } from "./schema.ts";

const spec = defaultSchema.spec;
const math = (tex: string): Inline => ({ type: "math", attrs: { tex } });
const mathBlock = (tex: string, id = "m"): Block => ({ id, type: "math_block", attrs: { tex } });
const read = (markdown: string, readSchema: SchemaSpec = spec) => unwrap(fromMarkdown(markdown, readSchema)).blocks;
/** Text with formulas as `⟨tex⟩`, blocks as their type and content. */
const outline = (blocks: readonly Block[]): string =>
  blocks
    .map((block) => {
      if (block.type === "math_block") return `[${String(block.attrs!.tex)}]`;
      if (block.children) return `${block.type}(${outline(block.children)})`;
      const text = (block.content ?? []).map((inline) => ("text" in inline ? inline.text : inline.type === "math" ? `⟨${String(inline.attrs!.tex)}⟩` : `{${inline.type}}`)).join("");
      return block.type === "paragraph" ? text : `${block.type}:${text}`;
    })
    .join(" / ");

describe("$…$ in Markdown", () => {
  test.each([
    ["Energy is $E = mc^2$.", "Energy is ⟨E = mc^2⟩."],
    ["$x$", "⟨x⟩"],
    ["$x$, $y$ and ($z$)", "⟨x⟩, ⟨y⟩ and (⟨z⟩)"],
    ["$a_1 * b_2 * c$ and *d*", "⟨a_1 * b_2 * c⟩ and d"],
    ["$a\nb$", "⟨a b⟩"],
    ["$\\$5 + x$", "⟨\\$5 + x⟩"],
    ["**$x$** [$y$](https://a.b)", "⟨x⟩ ⟨y⟩"],
    ["# On $\\pi$", "heading:On ⟨\\pi⟩"],
    ["$a < b$ and $c > d$", "⟨a < b⟩ and ⟨c > d⟩"],
    // Prices and shell variables.
    ["$5 and $10", "$5 and $10"],
    ["It costs $5.", "It costs $5."],
    ["from $5-$10 up to $20,000 and USD $30,000", "from $5-$10 up to $20,000 and USD $30,000"],
    ["set $HOME and $PATH", "set $HOME and $PATH"],
    ["$ x$ and $x $", "$ x$ and $x $"],
    ["\\$x$ and $x\\$", "$x$ and $x$"],
    ["$5 `a$` b", "$5 a$ b"],
    ["`$x$`", "$x$"],
    ["a $$ b $$ c", "a $$ b $$ c"],
    ["cost $5, area $x^2$", "cost $5, area ⟨x^2⟩"],
  ])("reads %j", (markdown, expected) => {
    expect(outline(read(markdown))).toBe(expected);
  });

  test("writes prices as they are, and escapes a dollar sign only where it would read as TeX", () => {
    const written = (text: string): string => toMarkdown(doc(p(t(text))));
    expect(written("$5 and $10")).toBe("$5 and $10\n");
    expect(written("costs $5")).toBe("costs $5\n");
    expect(written("the text $x$ itself")).toBe("the text \\$x\\$ itself\n");
    expect(written("$$")).toBe("\\$$\n");
    expect(toMarkdown(doc(p(t("Let "), math("x_1|y"), t("."))))).toBe("Let $x_1|y$.\n");
  });

  test("TeX that `$…$` can't hold is kept in a tag", () => {
    for (const tex of ["", " x", "x ", "a$b", "a`b", "a\nb", "\\"]) {
      const written = doc(p(t("a "), math(tex), t(" b")));
      expect(toMarkdown(written)).toContain('<span data-atom="math"');
      expect(unwrap(fromMarkdown(toMarkdown(written, { ids: true }), spec))).toEqual(written);
    }
    for (const after of [t("5"), t("$"), math("y")]) {
      const written = doc(p(math("x"), after, t(" b")));
      expect(outline(read(toMarkdown(written)))).toBe(outline(written.blocks));
    }
  });

  test("a schema without math reads dollar signs as text", () => {
    const { math: _math, ...atoms } = spec.atoms;
    const { math_block: _block, ...blocks } = spec.blocks;
    const without = { ...spec, atoms, blocks, topLevel: spec.topLevel?.filter((type) => type !== "math_block") } as SchemaSpec;
    expect(outline(read("$x$\n\n$$\ny\n$$\n", without))).toBe("$x$ / $$ y $$");
  });
});

describe("$$ in Markdown", () => {
  test.each([
    ["$$\nx^2\n$$\n", "[x^2]"],
    ["$$x^2$$\n", "[x^2]"],
    ["$$ x\n+ y $$\n", "[x\n+ y]"],
    ["Text\n$$\nx\n$$\nmore\n", "Text / [x] / more"],
    ["> $$\n> - a\n> # b\n> $$\n", "blockquote([- a\n# b])"],
    ["- a\n\n  $$\n  x\n    y\n  $$\n", "bullet_list(list_item(a / [x\n  y]))"],
    // Not closed before a blank line, or not alone on its line.
    ["$$\nx\n\ny\n$$\n", "$$ x / y / $$"],
    ["$$x$$ is text\n", "$$x$$ is text"],
    ["$$ pricing\n", "$$ pricing"],
    ["$$\n$$\n", "[]"],
    ["    $$\n    x\n    $$\n", "code_block:$$\nx\n$$"],
  ])("reads %j", (markdown, expected) => {
    expect(outline(read(markdown))).toBe(expected);
  });

  test("is written on lines of its own, with its id before it", () => {
    expect(toMarkdown(doc(mathBlock("a \\\\\nb")))).toBe("$$\na \\\\\nb\n$$\n");
    expect(toMarkdown(doc(mathBlock("x")), { ids: true })).toBe("<!-- b:m -->\n$$\nx\n$$\n");
    expect(toMarkdown(doc(ul(li(p(t("a")), mathBlock("x")))))).toBe("- a\n\n  $$\n  x\n  $$\n");
    for (const tex of ["", "a\n\nb", "a$$", " x", "a\r"]) expect(toMarkdown(doc(mathBlock(tex)))).toContain("<!-- block:math_block");
  });

  test("streams as blocks", () => {
    const reader = createMarkdownStreamReader(spec);
    const finished = (read: ReturnType<typeof reader.push>): readonly Block[] => {
      if (!read.ok) throw new Error(read.error.message);
      return read.value;
    };
    const blocks: Block[] = [];
    for (const piece of ["Then $x", "$ is\n\n$", "$\nx^2", "\n$$\n\nand $5"]) blocks.push(...finished(reader.push(piece)));
    blocks.push(...finished(reader.finish()));
    expect(outline(blocks)).toBe("Then ⟨x⟩ is / [x^2] / and $5");
  });
});

describe("math in HTML", () => {
  test("is MathML with its TeX, and reads back", () => {
    const written = doc(p(t("a "), math("x^2")), mathBlock("a < b"));
    const html = toHTML(written);
    expect(html).toContain('<span data-atom="math" data-attrs=\'{"tex":"x^2"}\'><math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><msup><mi>x</mi><mn>2</mn></msup><annotation encoding="application/x-tex">x^2</annotation>');
    expect(html).toContain('data-type="math_block" data-rendition');
    expect(html).toContain("<mo>&lt;</mo>");
    expect(unwrap(fromHTML(html, spec))).toEqual(written);
  });

  test("TeX that can't be drawn is its source", () => {
    const written = doc(p(math("\\foo<script>")), mathBlock("\\foo", "n"));
    expect(toHTML(written)).toContain("<code>\\foo&lt;script&gt;</code>");
    expect(unwrap(fromHTML(toHTML(written), spec))).toEqual(written);
  });

  test("MathML from elsewhere is read by the TeX it names", () => {
    const katex = '<p>So <span class="katex"><span class="katex-mathml"><math><semantics><mrow><mi>x</mi></mrow><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span><span class="katex-html" aria-hidden="true"><span>x2</span></span></span>.</p>';
    expect(outline(unwrap(fromHTML(katex, spec)).blocks)).toBe("So ⟨x^2⟩.");
    // Drawn without MathML, its characters are all there is.
    expect(outline(unwrap(fromHTML('<p><span class="katex"><span class="katex-html">x2</span></span></p>', spec)).blocks)).toBe("x2");
    const display = '<p>a <math display="block"><semantics><mi>y</mi><annotation encoding="application/x-tex">{\\displaystyle y}</annotation></semantics></math> b</p>';
    expect(outline(unwrap(fromHTML(display, spec)).blocks)).toBe("a / [y] / b");
    expect(outline(unwrap(fromHTML("<p><math><mi>x</mi><mo>+</mo><mi>y</mi></math></p>", spec)).blocks)).toBe("x+y");
  });
});

test("random documents with math and dollar signs keep them, with and without ids", () => {
  for (let seed = 1; seed <= propertyRuns(); seed++) {
    const document = randomDoc(seeded(seed * 31));
    expect(unwrap(fromMarkdown(toMarkdown(document, { ids: true }), schema)), `seed ${seed}`).toEqual(document);
  }
});

describe("hostile input", () => {
  const size = 300_000;
  test.each(["$", "$a ", "$a\\", "$a`", "$ ", "\\$", "$$", "$$\n", "$$a\n", "$$\na\n", "$a$", "$a$5", "<math>", '<math><annotation encoding="application/x-tex">{', "$5 {++a++}{>>s:b<<}"])("reads %j over and over in time", (unit) => {
    const text = unit.repeat(Math.ceil(size / unit.length));
    const run = (): void => {
      for (const result of [fromMarkdown(text, schema), fromHTML(text, schema)]) if (!result.ok) expect(["too_large", "too_deep"]).toContain(result.error.code);
    };
    run();
    expect(timeFastest(run).ms).toBeLessThan(timeBudgetMs());
  });

  test("writes a document full of dollar signs and formulas in time", () => {
    const content = Array.from({ length: 20_000 }, (_, i): Inline => (i % 2 ? math("x") : { text: "$a $" }));
    const document = doc({ id: "p", type: "paragraph", content });
    const run = (): void => void (toMarkdown(document), toHTML(document));
    run();
    expect(timeFastest(run).ms).toBeLessThan(timeBudgetMs());
  });
});
