import { defaultSchema } from "@molat/engine";
import type { Block, Inline, SchemaSpec } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createMarkdownStreamReader, fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { doc, li, p, t, ul, unwrap } from "./docs.ts";
import { createPartsReader } from "../src/markdown/stream.ts";
import { randomDoc, seeded } from "./random.ts";
import { schema } from "./schema.ts";

const spec = defaultSchema.spec;
const math = (tex: string): Inline => ({ type: "math", attrs: { tex } });
/** The same schema, which reads as Molat did before it had math. */
const withoutMath = ((): SchemaSpec => {
  const { math: _math, ...atoms } = spec.atoms;
  const { math_block: _block, ...blocks } = spec.blocks;
  return { ...spec, atoms, blocks, topLevel: spec.topLevel?.filter((type) => type !== "math_block") } as SchemaSpec;
})();
const mathBlock = (tex: string, id = "m"): Block => ({ id, type: "math_block", attrs: { tex } });
const read = (markdown: string, readSchema: SchemaSpec = spec) => unwrap(fromMarkdown(markdown, readSchema)).blocks;
const withoutIds = (blocks: readonly Block[]): unknown => JSON.parse(JSON.stringify(blocks, (key, value) => (key === "id" || key === "column" || key === "columns" ? undefined : value)));
/** The blocks of a stream that brings `size` characters at a time. */
const streamed = (markdown: string, size: number, readSchema: SchemaSpec = spec): Block[] => {
  const reader = createMarkdownStreamReader(readSchema);
  const blocks: Block[] = [];
  const add = (read: ReturnType<typeof reader.push>): void => {
    if (!read.ok) throw new Error(read.error.message);
    blocks.push(...read.value);
  };
  for (let at = 0; at < markdown.length; at += size) add(reader.push(markdown.slice(at, at + size)));
  add(reader.finish());
  return blocks;
};
/** The same, from the reader that gives a list item by item. */
const streamedByItem = (markdown: string, size: number): Block[] => {
  const reader = createPartsReader(spec, {}, true);
  const blocks: Block[] = [];
  const add = (part: ReturnType<typeof reader.push>): void => {
    if (part.error) throw new Error(part.error.message);
    if (part.items.length > 0) {
      const list = blocks.pop()!;
      blocks.push({ ...list, children: [...list.children!, ...part.items] } as Block);
    }
    blocks.push(...part.blocks);
  };
  for (let at = 0; at < markdown.length; at += size) add(reader.push(markdown.slice(at, at + size)));
  add(reader.finish());
  return blocks;
};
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
    expect(outline(read("$x$\n\n$$\ny\n$$\n", withoutMath))).toBe("$x$ / $$ y $$");
  });

  test.each([
    "Costs $5, see [docs](https://a.b/items?$filter=x) <!-- b:p -->",
    "Costs $5, see [docs](<https://a.b/items?$filter=x>)",
    'Costs $5, see [docs](https://a.b "the $filter one")',
    "Costs $5, see [docs](https://a.b/$x 'a $title') and US$",
    "Costs $5, see ![docs](https://a.b/$x.png) now",
    "Costs $5, see [![docs](https://a.b/$x.png)](https://a.b/$y)",
    "Costs $5, see [docs][$ref] now\n\n[$ref]: https://a.b/$x",
    "Costs $5, see [docs $x][] now\n\n[docs $x]: https://a.b/$x",
    "Costs $5, see [docs $x] now\n\n[docs $x]: https://a.b/$x",
    "Costs $5, see <https://a.b/items?$filter=x> now",
    "Costs $5, mail <a$b@c.de> now",
    "Costs $5, see https://a.b/items?$filter=x now",
    "Costs $5, see www.a.b/items?$filter=x now",
    "Costs $5, mail joe@a.de, US$",
    'Costs $5, see <a href="https://a.b/items?$filter=x">docs</a> now',
    "Costs $5, <!-- b$x --> now",
    "Costs $5, <b>US$</b> now",
    "[the API](https://api.x/items?$filter=a) costs US$ and [more](https://api.x/$x)",
    "[Costs $5](https://a.b), US$",
    "Costs $5 [US$](https://a.b)",
    "a <https://a.b/$x$> b",
    "a https://a.b/$x$ b",
    "[a](https://a.b/$x$) b",
  ])("a link, address or tag is read before a formula: %j", (markdown) => {
    expect(read(markdown).map(({ id: _id, ...block }) => block)).toEqual(read(markdown, withoutMath).map(({ id: _id, ...block }) => block));
    expect(JSON.stringify(read(markdown))).not.toContain('"math"');
  });

  const descriptions = ["$x^*$", "$[a, b]$", "$\\{a, b\\}$", "$\\int f \\, dx$", "$a \\\\ b$", "$a<b$", "$a$ b", "$x_i$", "$HOME/[a]:$PATH", "Prices: $5* to US$ 9*", "$5 [a](b) US$", "`$a$`", "costs $5"];
  test.each(descriptions)("an image's description is plain text, saved and loaded without change: %j", (alt) => {
    const image = (id: string): Block => ({ id, type: "image", attrs: { src: "https://a.b/c.png", alt } });
    for (const written of [doc(image("i")), doc(ul(li(image("i")))), doc({ ...image("i"), attrs: { ...image("i").attrs, title: "$t$" } }), doc({ ...image("i"), attrs: { ...image("i").attrs, width: 20 } })]) {
      let read = written;
      for (let i = 0; i < 3; i++) read = unwrap(fromMarkdown(toMarkdown(read, { ids: true }), spec));
      expect(read).toEqual(written);
    }
  });

  test("a formula never runs into or out of a description, and one beside it is still read", () => {
    expect(read("$a ![b$ c](https://a.b/c.png) $d$")).toMatchObject([{ content: [{ text: "$a" }] }, { attrs: { alt: "b$ c" } }, { content: [{ type: "math", attrs: { tex: "d" } }] }]);
  });

  test("a formula next to links, in one and with brackets of its own is still read", () => {
    expect(outline(read("[$x$](https://a.b/$c) $a[i][j]$, $f(x)$ and $[0,1)$ or [see](u),$y$"))).toBe("⟨x⟩ ⟨a[i][j]⟩, ⟨f(x)⟩ and ⟨[0,1)⟩ or see,⟨y⟩");
  });

  test("TeX that would read as a link or tag there is kept in a tag", () => {
    const link = { type: "link", attrs: { href: "https://a.b/" } };
    for (const written of [
      doc(p(math("f[x](y)"))),
      doc(p(math("a<b>c"))),
      doc(p(math("a<!--b"), t(" --> c"))),
      doc(p(math("<b"), t(" c> d"))),
      doc(p(math("<b c=x"), t(" d> e"))),
      doc(p({ text: "see " }, { ...math("[a"), marks: [link] }, { text: " b", marks: [link] })),
      doc(p({ text: "see " }, { ...math("a]"), marks: [link] }, { text: " b", marks: [link] })),
      doc(p(t("[see "), math("a](b)"), t("](c)"))),
      doc(p(t("https://a.b/"), math("x"))),
      doc(p(t("joe"), math("x@a.de"))),
    ]) {
      const back = unwrap(fromMarkdown(toMarkdown(written, { ids: true }), spec));
      expect(back.blocks[0]!.content!.filter((inline) => !("text" in inline)), toMarkdown(written)).toEqual(written.blocks[0]!.content!.filter((inline) => !("text" in inline)));
    }
  });

  test("suggestions and comments are read before formulas, which may stand inside one", () => {
    const marked = { keepReviewMarks: true };
    for (const markdown of [
      "Add {--$HOME--}{>>s:s1 a:user:ann<<}{++$PREFIX++}{>>s:s1 a:user:ann<<}/bin to the path.",
      "{==$AAPL==}{>>t:t1<<}/$MSFT went up.",
      "Between ${==5==}{>>t:t1<<} and US$, roughly",
      "$$5 or {++6++}{>>s:s1 a:user:ann<<} $$",
      "$$\n{==a==}{>>t:t1<<}\nb $$",
      "| a |\n| --- |\n| {==$A==}{>>t:t1<<}/$B |",
    ]) {
      const saved = `${markdown}\n`;
      expect(read(saved, spec), markdown).toHaveLength(1);
      expect(withoutIds(unwrap(fromMarkdown(saved, spec, marked)).blocks), markdown).toEqual(withoutIds(unwrap(fromMarkdown(saved, withoutMath, marked)).blocks));
      expect(withoutIds(streamed(saved, 1)), markdown).toEqual(withoutIds(read(saved)));
    }
    const inside = unwrap(fromMarkdown("so {++$x^2$++}{>>s:s1 a:user:ann<<} and {==a $y$ b==}{>>t:t1<<}, $z$.\n", spec, marked)).blocks[0]!.content!;
    expect(inside.filter((inline) => !("text" in inline)).map((inline) => [("attrs" in inline && inline.attrs?.tex) || "", inline.marks?.map(({ type }) => type) ?? []])).toEqual([["x^2", ["insertion"]], ["y", ["comment"]], ["z", []]]);
  });

  test.each(["{++a", "a++}", "{==a==}", "a{>>b", "a{++b++}{>>s:s1 a:user:ann<<}c", "x--}", "{--"])("TeX that looks like a review mark comes back beside a suggestion: %j", (tex) => {
    const insertion = { type: "insertion", attrs: { suggestion: "s1", author: { kind: "user", id: "ann" } } };
    for (const content of [[math(tex)], [t("a "), math(tex), t(" b")], [{ ...math(tex), marks: [insertion] }], [t("p", insertion), math(tex), t("q", insertion)], [math(tex), t("q", insertion), math(tex)]] as Inline[][]) {
      const written = doc({ id: "p", type: "paragraph", content });
      expect(unwrap(fromMarkdown(toMarkdown(written, { ids: true, suggestions: "markup" }), spec, { keepReviewMarks: true }))).toEqual(written);
    }
  });

  test("a saved block's id never ends up in a formula", () => {
    const saved = "- $$ cost <!-- b:l/i/p -->\n  - - ```sh <!-- b:l2/i2/c -->\n      echo $$\n      ```\n";
    expect(withoutIds(read(saved))).toEqual(withoutIds(read(saved, withoutMath)));
    const tex = "a <!-- b:x -->\nb";
    expect(unwrap(fromMarkdown(toMarkdown(doc(mathBlock(tex)), { ids: true }), spec))).toEqual(doc(mathBlock(tex)));
  });

  test("a dollar sign in a link's address leaves suggestions alone", () => {
    const suggested = (markdown: string) => JSON.stringify(unwrap(fromMarkdown(markdown, spec, { keepReviewMarks: true })).blocks[0]!.content);
    for (const markdown of [
      "[the API](https://api.x/items?$filter=a) gives {++$x^2$++}{>>s:s1 a:user:ann<<} <!-- b:p -->",
      "https://api.x/items?$filter=a gives {++$x^2$++}{>>s:s1 a:user:ann<<} <!-- b:p -->",
      "[the API $f][] gives {++$x^2$++}{>>s:s1 a:user:ann<<} <!-- b:p -->\n\n[the api $f]: https://a.b",
    ]) {
      const content = suggested(markdown);
      expect(content, markdown).toContain('"insertion"');
      expect(content, markdown).toContain('"x^2"');
      expect(content, markdown).not.toContain("{++");
    }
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
    ["$$\nx\n\ny\n$$\n", "$$ x / y $$"],
    ["$$x$$ is text\n", "$$x$$ is text"],
    ["$$ pricing\n", "$$ pricing"],
    ["$$\n$$\n", "[]"],
    ["    $$\n    x\n    $$\n", "code_block:$$\nx\n$$"],
  ])("reads %j", (markdown, expected) => {
    expect(outline(read(markdown))).toBe(expected);
  });

  const unclosed = [
    "- $$ Moderate <!-- b:l/i/p -->\n  - Joe's <!-- b:l2/a/pa -->\n  - Al's <!-- b:b/pb -->\n",
    "$$ Moderate\n- Joe's\n- Al's\n",
    "$$$ Expensive\n- Joe's\n",
    "$$ Budget <!-- b:p -->\n# Heading <!-- b:h -->\n",
    "$$ Budget\n# Heading\ntext\n",
    "$$ a | b\n--- | ---\n1 | 2\n",
    "$$ a\n<!-- b:t -->\n| a | b |\n| - | - |\n| 1 | 2 |\n",
    "$$ cost\n```sh\necho a\n\necho b\n```\n# Rest\n",
    "$$ cost\n```sh\n$$ a\n```\n# Rest\n\nend $$\n",
    "$$ cost\n```sh\necho $$\n```\n# Rest\n",
    "$$\n~~~\na $$\n~~~\n",
    "- $$ cost\n  ```\n  a $$\n  ```\n",
    "$$\n- a\n- b\n",
    "$$\n> quote\n",
    "> $$ a\n> - b\n\nlater $$\n",
    "> $$ a\n> - b\nlazy $$\n",
    "> $$ a\n>\n> b $$\n",
    "- $$ a\n- b $$\n",
    "- $$ a\nlazy $$\n",
    "- $$ a\n\n  b $$\n",
    "1. $$ a\n   - b\n   ---\n2. c\n",
    "$$ a\n$$ b\n***\n$$ c\n",
    "$$ a\n<div>\nb\n</div>\n",
    "text\n$$\n- a\n",
    "$$ a\r\n- b\r\n",
    "$$ a\r- b\r",
  ];
  test.each(unclosed)("nothing closes it, so the lines read as they would without math: %j", (markdown) => {
    const expected = withoutIds(read(markdown, withoutMath));
    expect(withoutIds(read(markdown))).toEqual(expected);
    expect(JSON.stringify(read(markdown))).not.toContain("math_block");
    for (const size of [1, 7, 1000]) expect(withoutIds(streamed(markdown, size))).toEqual(expected);
  });

  test("keeps the ids of the blocks after a line that starts with dollar signs", () => {
    const markdown = unclosed[0]!;
    expect(read(markdown)).toEqual(read(markdown, withoutMath));
    expect(JSON.stringify(read(markdown))).toContain('"id":"pa"');
  });

  test("a stream reads the same blocks as the whole text", () => {
    const pieces = ["$$ a", "$$", "b $$", "$$ c $$", "> $$ d", "> $$", "- $$ e", "  $$", "  f", "", ">", "```", "# h", "text", "| a |", "| - |", "<!-- block:callout -->", "<!-- /block:callout -->"];
    for (let seed = 1; seed <= propertyRuns(); seed++) {
      const random = seeded(seed * 17);
      const markdown = Array.from({ length: 2 + Math.floor(random() * 12) }, () => pieces[Math.floor(random() * pieces.length)]!).join("\n");
      const whole = withoutIds(read(markdown));
      const isEmpty = JSON.stringify(whole) === '[{"type":"paragraph","content":[]}]';
      if (!isEmpty) expect(withoutIds(streamed(markdown, 1 + Math.floor(random() * 9))), JSON.stringify(markdown)).toEqual(whole);
    }
  });

  test("text that starts with dollar signs is written so that a later line can't close it", () => {
    const written = doc(ul(li(p(t("$$ a")), ul(li(p(t("b $$")))))));
    const markdown = toMarkdown(written);
    expect(markdown).toContain("- \\$$ a");
    expect(outline(read(markdown))).toBe(outline(written.blocks));
  });

  test("is written on lines of its own, with its id before it", () => {
    expect(toMarkdown(doc(mathBlock("a \\\\\nb")))).toBe("$$\na \\\\\nb\n$$\n");
    expect(toMarkdown(doc(mathBlock("x")), { ids: true })).toBe("<!-- b:m -->\n$$\nx\n$$\n");
    expect(toMarkdown(doc(ul(li(p(t("a")), mathBlock("x")))))).toBe("- a\n\n  $$\n  x\n  $$\n");
    for (const tex of ["", "a\n\nb", "a{++b++}{>>s:s<<}", "a$$", " x", "a\r", "a\n```\nb", "a\n  ~~~"]) expect(toMarkdown(doc(mathBlock(tex)))).toContain("<!-- block:math_block");
  });

  test("a stream of lists that hold equations, given item by item, reads as the whole text", () => {
    const pieces = ["- a", "- $$ x", "- $$", "  $$", "  $$ y $$", "- b $$", "  x", "$$", "$$ z", "z $$", "", "", "text", "1. $$ q $$", "  - $$", "    $$"];
    for (let run = 0; run < propertyRuns() * 10; run++) {
      const random = seeded(run + 1);
      const markdown = Array.from({ length: 2 + Math.floor(random() * 9) }, () => pieces[Math.floor(random() * pieces.length)]!).join("\n");
      expect(withoutIds(streamedByItem(markdown, 1 + Math.floor(random() * 9))), JSON.stringify(markdown)).toEqual(withoutIds(streamed(markdown, 1_000)));
    }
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

  test("in a toggle's title is drawn in HTML, and is its TeX in Markdown", () => {
    for (const title of [p(t("Why "), math("a < b")), { ...p(math("x^2")), type: "heading", attrs: { level: 2 } }]) {
      const written = doc({ id: "toggle", type: "toggle", children: [title, p(t("Because"))] });
      expect(toHTML(written)).toContain("<math");
      const markdown = toMarkdown(written, { ids: true });
      expect(markdown).toContain("<summary");
      expect(markdown).not.toContain("<math");
      expect(unwrap(fromMarkdown(markdown, spec))).toEqual(written);
    }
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
    expect(outline(unwrap(fromHTML('<p><span class="katex"><span class="katex-mathml"><math></math></span><span class="katex-html">x2</span></span></p>', spec)).blocks)).toBe("x2");
    // Its tags would be lost from the TeX, so what is drawn is kept instead.
    expect(outline(unwrap(fromHTML('<p><math><semantics><mi>drawn</mi><annotation encoding="application/x-tex">a <b>c</b> d</annotation></semantics></math></p>', spec)).blocks)).toContain("drawn");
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

test("what is inside formulas from a page isn't counted as text under the marks around them", () => {
  const drawn = `<span class="mord">x</span>`.repeat(30);
  const formula = `<span class="katex"><span class="katex-mathml"><math><semantics><mrow>${"<mi>x</mi>".repeat(30)}</mrow><annotation encoding="application/x-tex">x</annotation></semantics></math></span><span class="katex-html">${drawn}</span></span>`;
  const marks = Array.from({ length: 40 }, (_, i) => `<span data-mark="m${i}">`).join("");
  // Each formula is about 130 elements and pieces of text, and 4 elements the marks are copied for.
  const read = fromHTML(`<p>${marks}${formula.repeat(150)}`, schema, { maxWork: 100_000 });
  if (!read.ok) throw new Error(read.error.message);
  expect(read.value.blocks[0]!.content).toHaveLength(150);
});

describe("hostile input", () => {
  const size = 300_000;
  // As much as a stream takes without a blank line; it refuses a longer piece without reading it.
  const streamSize = 120_000;
  const wholeStream = (text: string) => {
    const reader = createMarkdownStreamReader(schema);
    const pushed = reader.push(text);
    return pushed.ok ? reader.finish() : pushed;
  };
  test.each(["$", "$a ", "$a\\", "$a`", "$ ", "\\$", "$$", "$$\n", "$$a\n", "$$\na\n", "$a$", "$a$5", "<math>", '<math><annotation encoding="application/x-tex">{', "$5 {++a++}{>>s:b<<}", "$$ a\n- b\n", "> $$ a\n", "- $$ a\n", "- $$ a\n\n", "> $$ a\n>\n", "$$ a\n```\n```\n", "> - $$ a\n>   b\n", "$a [b](", "$a](b) ", "$a <b c=", "$a <!-- ", "$a$ https://a.b/$", "$[a]$ ", "$a@b.c$", "![$a$", "![$a$](b)", "![![$a$](b) "])("reads %j over and over in time", (unit) => {
    const text = unit.repeat(Math.ceil(size / unit.length));
    const run = (): void => {
      for (const result of [fromMarkdown(text, schema), fromHTML(text, schema), wholeStream(text.slice(0, streamSize))]) if (!result.ok) expect(["too_large", "too_deep", "stream_too_large", "stream_too_long"]).toContain(result.error.code);
    };
    run();
    expect(timeFastest(run).ms).toBeLessThan(timeBudgetMs());
  });

  test("reads a line of comments that never close after a $$ in time", () => {
    const text = `$$ ${"<!-- b:".repeat(streamSize / 7)}`;
    const run = (): void => {
      expect(wholeStream(text).ok).toBe(true);
      fromMarkdown(text, schema, { maxWork: Number.POSITIVE_INFINITY });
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

test("a document's formulas have a limit on what they add when drawn, then show their TeX", () => {
  const tex = "()".repeat(4_000);
  const many = doc(...Array.from({ length: 200 }, (_, i): Block => (i % 2 ? mathBlock(tex, `m${i}`) : { id: `p${i}`, type: "paragraph", content: [math(tex)] })));
  const html = toHTML(many);
  expect(html.length).toBeLessThan(200 * tex.length * 2 + 11_000_000);
  expect(html).toContain("<math");
  expect(html).toContain("<code>()");
  expect(unwrap(fromHTML(html, spec, { maxLength: html.length }))).toEqual(many);
});

test("those in the titles of toggles count towards it too", () => {
  const tex = "()".repeat(4_000);
  const many = doc(...Array.from({ length: 200 }, (_, i): Block => ({ id: `t${i}`, type: "toggle", children: [{ id: `p${i}`, type: "paragraph", content: [math(tex)] }, { id: `b${i}`, type: "paragraph", content: [] }] })));
  expect(toHTML(many).length).toBeLessThan(200 * tex.length * 2 + 11_000_000);
});
