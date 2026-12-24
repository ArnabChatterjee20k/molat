// An image in the middle of a text: it becomes a block at its place, and no words join (#1314).
import { defaultSchemaSpec, type Attrs, type Block, type Doc, type Inline, type Mark } from "@molat/engine";
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createMarkdownStreamReader, fromHTML, fromMarkdown, toMarkdown } from "../src/index.ts";
import { unwrap } from "./docs.ts";

const picture = "![a](https://e.com/a.png)";
const tag = `<img src="https://e.com/a.png">`;

/** Blocks as short text: an image as `[image]`, a line break as `/`, a text block that isn't a paragraph with its type. */
function shown(blocks: readonly Block[]): string[] {
  return blocks.flatMap((block): string[] => {
    if (block.type === "image") return ["[image]"];
    const text = (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "/")).join("");
    const own = block.content ? [block.type === "paragraph" ? text : `${block.type}: ${text}`] : [];
    return [...own, ...shown(block.children ?? [])];
  });
}
const read = (markdown: string): readonly Block[] => unwrap(fromMarkdown(markdown, defaultSchemaSpec)).blocks;

/** `markdown` read as a streamed answer that arrives in pieces of `size` characters. */
function readStreamed(markdown: string, size: number): Block[] {
  const reader = createMarkdownStreamReader(defaultSchemaSpec);
  const blocks: Block[] = [];
  for (let at = 0; at <= markdown.length; at += size) {
    const read = reader.push(markdown.slice(at, at + size));
    if (!read.ok) throw new Error(read.error.message);
    blocks.push(...read.value);
  }
  const rest = reader.finish();
  if (!rest.ok) throw new Error(rest.error.message);
  return [...blocks, ...rest.value];
}

const cases: readonly [name: string, markdown: string, expected: string[]][] = [
  ["between two words", `One ${picture} two.`, ["One", "[image]", "two."]],
  ["right against the words", `One${picture}two.`, ["One", "[image]", "two."]],
  ["as a tag", `One ${tag} two.`, ["One", "[image]", "two."]],
  ["on a line of its own", `One\n${picture}\ntwo.`, ["One", "[image]", "two."]],
  ["after a line break", `One  \n${picture} two.`, ["One", "[image]", "two."]],
  ["inside bold text", `**One ${picture} two**`, ["One", "[image]", "two"]],
  ["in a link", `One [${picture}](https://e.com) two`, ["One", "[image]", "two"]],
  ["next to code that ends in a space", `One \`x  \`${picture} two`, ["One x  ", "[image]", "two"]],
  ["two in a row", `One ${picture} ${picture} two`, ["One", "[image]", "[image]", "two"]],
  ["two apart", `One ${picture} two ${picture} three`, ["One", "[image]", "two", "[image]", "three"]],
  ["at the start", `${picture} two`, ["[image]", "two"]],
  ["at the end", `One ${picture}`, ["One", "[image]"]],
  ["in a list item", `- One ${picture} two\n- three`, ["One", "[image]", "two", "three"]],
  ["in a heading", `# One ${picture} two`, ["heading: One", "[image]", "heading: two"]],
  ["in a table cell", `|a|\n|-|\n|One ${picture} two|`, ["a", "One", "[image]", "two"]],
  ["in a table cell, before bold text", `|a|\n|-|\n|One ${picture} **two**|`, ["a", "One", "[image]", "two"]],
];

describe("an image in the middle of a text stays at its place, and no words join", () => {
  test.each(cases)("%s", (_, markdown, expected) => {
    expect(shown(read(markdown))).toEqual(expected);
    for (const size of [1, 7, 1000]) expect(shown(readStreamed(markdown, size))).toEqual(expected);
  });

  test("Markdown and HTML read the same", () => {
    expect(shown(read(`One ${picture} two.`))).toEqual(shown(unwrap(fromHTML(`<p>One ${tag} two.</p>`, defaultSchemaSpec)).blocks));
  });

  test("the text before it keeps the id", () => {
    expect(read(`One ${picture} two <!-- b:x -->`)[0]).toEqual({ id: "x", type: "paragraph", content: [{ text: "One" }] });
  });
});

test("an image in a table cell is still there after the table is written and read again", () => {
  const blocks = read(`|a|\n|-|\n|One ${picture} two|`);
  expect(shown(read(toMarkdown({ blocks })))).toEqual(["a", "One", "[image]", "two"]);
});

describe("a table with images in its cells is written as a pipe table", () => {
  const image = (id: string, attrs: Attrs = {}): Block => ({ id, type: "image", attrs: { src: "https://e.com/a.png", ...attrs } });
  const text = (id: string, content: string | readonly Inline[]): Block => ({ id, type: "paragraph", content: typeof content === "string" ? [{ text: content }] : content });
  /** A table with a header row, and one row with these blocks in its first cell and a word in its second. */
  const tableWith = (cell: readonly Block[]): Doc => {
    const row = (id: string, cells: readonly (readonly Block[])[], attrs?: Attrs): Block => ({ id, type: "table_row", ...(attrs ? { attrs } : {}), children: cells.map((children, c) => ({ id: `${id}${c}`, type: "table_cell", attrs: { column: `c${c}` }, children })) });
    return { blocks: [{ id: "t", type: "table", children: [{ id: "c0", type: "table_column" }, { id: "c1", type: "table_column" }, row("h", [[text("h0p", "A")], [text("h1p", "B")]], { header: true }), row("r", [cell, [text("r1p", "z")]])] }] };
  };
  const withoutIds = (blocks: readonly Block[]): unknown => JSON.parse(JSON.stringify(blocks, (key, value: unknown) => (key === "id" || key === "column" ? undefined : value)));

  const cells: readonly [string, readonly Block[]][] = [
    ["only an image", [image("i")]],
    ["two images", [image("i"), image("j")]],
    ["text and an image", [text("p", "One"), image("i")]],
    ["an image and text", [image("i"), text("p", "two")]],
    ["an image between two texts", [text("p", "One"), image("i"), text("q", "two")]],
    ["several of both", [image("i"), text("p", "One"), image("j"), image("k"), text("q", [{ text: "two", marks: [{ type: "bold" }] }, { text: " three" }]), image("l")]],
    ["images with a size, a caption and a pipe in every part", [text("p", "a|b"), image("i", { width: 20, height: 10, caption: "c|d" }), image("j", { src: "https://e.com/a|b.png", alt: "e|f", title: "g|h" })]],
    ["code and a line break inside the text", [text("p", [{ text: "x  ", marks: [{ type: "code" }] }]), image("i"), text("q", [{ text: "two" }, { type: "hard_break" }, { text: "three" }])]],
    ["text that looks like Markdown", [text("p", "- # *a* ![x](y) !"), image("i"), text("q", "[z] `b` | \\")]],
    ["more emphasis than a row can hold", [text("p", Array.from({ length: 800 }, (_, n): Inline => (n % 2 ? { text: "b", marks: [{ type: "bold" }] } : { text: "a" }))), image("i", { alt: "x" })]],
    ["a suggestion on an image", [text("p", "One"), { ...image("i"), suggestion: { kind: "insert", suggestion: "s", author: { kind: "user", id: "ana" } } }]],
  ];

  test.each(cells)("%s", (_, cell) => {
    const doc = tableWith(cell);
    const written = toMarkdown(doc, { ids: true });
    expect(written).not.toContain("<!-- block:");
    expect(unwrap(fromMarkdown(written, defaultSchemaSpec, { keepReviewMarks: true }))).toEqual(doc);
    const plain = toMarkdown(doc, { suggestions: "accepted" });
    expect(plain).not.toContain("<!--");
    expect(withoutIds(read(plain))).toEqual(withoutIds(unwrap(fromMarkdown(toMarkdown(doc, { ids: true, suggestions: "accepted" }), defaultSchemaSpec)).blocks));
  });

  test.each<[string, readonly Block[]]>([
    ["two paragraphs in a row", [image("i"), text("p", "One"), text("q", "two")]],
    ["an empty paragraph", [image("i"), text("p", [])]],
    ["a space at the end of the text before an image", [text("p", "One "), image("i")]],
    ["a line break before an image", [text("p", [{ text: "One" }, { type: "hard_break" }]), image("i")]],
    ["a list", [image("i"), { id: "l", type: "bullet_list", children: [{ id: "li", type: "list_item", children: [text("p", "x")] }] }]],
  ])("what a pipe table can't hold exactly keeps the comment form: %s", (_, cell) => {
    const doc = tableWith(cell);
    const written = toMarkdown(doc, { ids: true });
    expect(written).toContain("<!-- block:table");
    expect(unwrap(fromMarkdown(written, defaultSchemaSpec))).toEqual(doc);
  });

  test("random cells read back as they were", () => {
    const words = fc.array(fc.constantFrom("a", " ", "|", "*", "_", "!", "[", "]", "(", ")", "`", "\\", "<", ">", "$", "&", "{", "}", "~", "#", "-", "\n", "http://e.com"), { minLength: 1, maxLength: 6 }).map((all) => all.join(""));
    const marks = fc.constantFrom<readonly Mark[]>([], [{ type: "bold" }], [{ type: "code" }], [{ type: "link", attrs: { href: "https://e.com/|" } }]);
    const paragraph = fc.array(fc.tuple(words, marks), { minLength: 1, maxLength: 3 }).map((runs) => (id: string) => text(id, runs.map(([run, own]) => (own.length ? { text: run, marks: own } : { text: run }))));
    const picture = fc.record({ alt: fc.option(words, { nil: undefined }), title: fc.option(words, { nil: undefined }), width: fc.option(fc.integer({ min: 1, max: 99 }), { nil: undefined }) }).map(({ alt, title, width }) => (id: string) => image(id, { ...(alt ? { alt } : {}), ...(title ? { title } : {}), ...(width === undefined ? {} : { width }) }));
    let pipeTables = 0;
    fc.assert(
      fc.property(fc.array(fc.oneof(paragraph, picture), { minLength: 1, maxLength: 4 }), (blocks) => {
        const cell = blocks.map((block, n) => block(`x${n}`));
        if (!cell.some(({ type }) => type === "image")) return;
        const doc = tableWith(cell);
        const written = toMarkdown(doc, { ids: true });
        if (written.includes("<!-- block:")) return;
        pipeTables++;
        const again = unwrap(fromMarkdown(written, defaultSchemaSpec));
        expect(again.blocks[0]!.children!.map(({ id }) => id)).toEqual(["c0", "c1", "h", "r"]);
        // Text is compared by how it is written: a line break in a run reads as a break of its own.
        expect(toMarkdown(again, { ids: true })).toBe(written);
        expect(again.blocks[0]!.children![3]!.children![0]!.children!.map(({ id, attrs }) => [id, attrs])).toEqual(cell.map(({ id, attrs }) => [id, attrs]));
      }),
      { numRuns: propertyRuns() },
    );
    expect(pipeTables).toBeGreaterThan(propertyRuns() / 10);
  });

  test("a large table of images is written within budget", () => {
    const row = (r: number): Block => ({ id: `r${r}`, type: "table_row", ...(r === 0 ? { attrs: { header: true } } : {}), children: Array.from({ length: 10 }, (_, c): Block => ({ id: `r${r}c${c}`, type: "table_cell", attrs: { column: `c${c}` }, children: [text(`r${r}c${c}p`, "One"), image(`r${r}c${c}i`)] })) });
    const doc: Doc = { blocks: [{ id: "t", type: "table", children: [...Array.from({ length: 10 }, (_, c): Block => ({ id: `c${c}`, type: "table_column" })), ...Array.from({ length: 200 }, (_, r) => row(r))] }] };
    const { ms, value } = timeFastest(() => toMarkdown(doc, { ids: true }));
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(value).not.toContain("<!-- block:");
  });
});

test("of several id comments in a text with images, each names what it is after", () => {
  const ids = (markdown: string): string[] => read(markdown).map(({ id }) => id);
  expect(ids(`One <!-- b:x --> ${picture} <!-- b:y --> two <!-- b:z -->`)).toEqual(["x", "y", "z"]);
  expect(ids(`${picture} <!-- b:y --> ${picture} <!-- b:z --> two`).slice(0, 2)).toEqual(["y", "z"]);
});

describe("words stay apart where something between them is left out", () => {
  test.each([
    ["an image tag without an address", `One <img alt="x"> two`, /^One +two$/],
    ["an image we refuse", `One <img src="javascript:a"> two`, /^One +two$/],
    ["an id comment", "One <!-- b:x --> two", /^One two$/],
    ["an id comment before bold text", "One <!-- b:x --> **two**", /^One two$/],
    ["an id comment right after the word", "One<!-- b:x --> two", /^One two$/],
    ["an id comment right before the word", "One <!-- b:x -->two", /^One two$/],
    ["an id comment at the end of a line", "One <!-- b:x -->\ntwo", /^One two$/],
    ["an id comment at the end", "One <!-- b:x -->", /^One$/],
  ])("%s", (_, markdown, expected) => {
    const texts = shown(read(markdown));
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatch(expected);
  });
});

test.each([
  ["images between words", `a ![b](c.png) `, 2_600],
  ["images with long blanks around them in bold", `**a${" ".repeat(50)}![b](c.png)${" ".repeat(50)}b** `, 1_300],
  ["line breaks before an image", "<br>", 14_000],
])("%s: about as much as is accepted reads within budget", (_, unit, count) => {
  const markdown = `x ${unit.repeat(count)} ![b](c.png) y`;
  const { ms, value } = timeFastest(() => fromMarkdown(markdown, defaultSchemaSpec));
  expect(ms).toBeLessThan(timeBudgetMs());
  expect(value.ok).toBe(true);
});
