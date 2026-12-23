// Text, attrs and links made of characters Markdown gives a meaning, in every place a document can
// hold them: each document must read back as it was.
import { describe, expect, test } from "vitest";
import { defineBlock } from "@molat/engine";
import type { Block, Doc, Inline, JsonValue, Mark } from "@molat/engine";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { markKey, normalizeInlines } from "../src/inline.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { seeded } from "./random.ts";
import { schema } from "./schema.ts";

const read = (text: string, options: Parameters<typeof fromMarkdown>[2] = {}): Doc => {
  const result = fromMarkdown(text, schema, { keepReviewMarks: true, ...options });
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const paragraph = (id: string, ...content: Inline[]): Block => ({ id, type: "paragraph", content });
const heading = (text: string): Doc => ({ blocks: [{ id: "h", type: "heading", attrs: { level: 5 }, content: [{ text }] }] });
const oneCell = (...content: Inline[]): Doc => ({
  blocks: [{ id: "t", type: "table", children: [{ id: "c", type: "table_column" }, { id: "r", type: "table_row", attrs: { header: true }, children: [{ id: "x", type: "table_cell", attrs: { column: "c" }, children: [paragraph("p", ...content)] }] }] }],
});
const link = (href: string, title?: string): Mark => ({ type: "link", attrs: title === undefined ? { href } : { href, title } });
const inserted: Mark = { type: "insertion", attrs: { suggestion: "s1", author: { kind: "user", id: "ann" } } };

describe("a pipe in a table cell", () => {
  const cells: Record<string, Inline[]> = {
    "an atom's attrs": [{ type: "mention", attrs: { id: "a|b", label: "x|y" } }],
    "an atom's extra": [{ type: "mention", attrs: { id: "a" }, extra: { k: "a|b" } }],
    "an atom's type": [{ type: "m|n" }],
    "a mark's attrs": [{ text: "x", marks: [{ type: "glow", attrs: { a: "|" }, extra: { b: "||" } }] }],
    "a code mark's attrs": [{ text: "x|y", marks: [{ type: "code", attrs: { a: "|" } }] }],
    "a run's extra": [{ text: "x", extra: { k: "|" } }],
    "a link": [{ text: "x|y", marks: [link("https://a.b/c|d", "q|r")] }],
    "a link with other attrs": [{ text: "x", marks: [{ type: "link", attrs: { href: "https://a.b/c|d", rel: "|" } }] }],
    "code after a backslash": [{ text: "a\\|b\\\\|c", marks: [{ type: "code" }] }],
  };
  test.each(Object.entries(cells))("in %s keeps the table", (_, content) => {
    const doc = oneCell(...content);
    const written = toMarkdown(doc, { ids: true });
    expect(written).toContain("| --- |");
    expect(read(written)).toEqual(doc);
  });
});

describe("a heading that ends in #", () => {
  test.each(["#", "##", "a #", "a ##", "# #", "a#", "a\\#", "a # ", "\\", "# a", "- a", "1. a", ">"])("%j reads back the same, with and without ids", (text) => {
    expect(read(toMarkdown(heading(text), { ids: true }))).toEqual(heading(text));
    const written = toMarkdown(heading(text));
    const back = read(written).blocks[0]!;
    expect(back.content).toEqual([{ text }]);
    expect(toMarkdown({ blocks: [back] })).toBe(written);
  });
});

describe("space at the edges of a list item", () => {
  test.each(["a\u00a0", "\u00a0", "\u2003a\u2003", "a\ufeff", "  a  ", "\ta\t"])("%j is kept", (text) => {
    for (const type of ["bullet_list", "ordered_list"]) {
      const doc: Doc = { blocks: [{ id: "l", type, children: [{ id: "i", type: "list_item", children: [paragraph("p", { text })] }] }] };
      expect(read(toMarkdown(doc)).blocks[0]!.children![0]!.children![0]!.content).toEqual([{ text }]);
      expect(read(toMarkdown(doc, { ids: true }))).toEqual(doc);
    }
  });

  test("a task's text that a custom block would read as itself, however it is escaped, keeps its text and ids", () => {
    const embed = defineBlock({ type: "embed", spec: { kind: "atom", attrs: { url: { validate: (value) => typeof value === "string" } } }, fromMarkdown: () => ({ url: "https://example.com" }) });
    const doc: Doc = {
      blocks: [
        { id: "l", type: "task_list", children: [{ id: "i", type: "task_item", attrs: { checked: true }, children: [paragraph("p", { text: "hello" })] }] },
        paragraph("q", { text: "hello " }),
      ],
    };
    const written = toMarkdown(doc, { ids: true, blocks: [embed] });
    expect(written).toBe("- [x] hello<wbr> <!-- b:l/i/p -->\n\nhello&#32;<wbr> <!-- b:q -->\n");
    expect(read(written, { blocks: [embed] })).toEqual(doc);
    expect(read(toMarkdown(doc, { blocks: [embed] }), { blocks: [embed] }).blocks[0]!.children![0]!.children![0]!.content).toEqual([{ text: "hello" }]);
  });
});

describe("text that would start something else", () => {
  test("a line of `:---` after a break doesn't make a table", () => {
    const doc: Doc = { blocks: [paragraph("p", { text: "a" }, { type: "hard_break" }, { text: ":---" })] };
    expect(read(toMarkdown(doc)).blocks.map(({ type, content }) => ({ type, content }))).toEqual([{ type: "paragraph", content: doc.blocks[0]!.content }]);
  });

  test("a carriage return in text doesn't end the block", () => {
    const doc: Doc = { blocks: [paragraph("p", { text: "a\r- b" }, { text: "c\rd", marks: [{ type: "code" }] }), { id: "h", type: "heading", attrs: { level: 1 }, content: [{ text: "a\rb" }] }] };
    expect(read(toMarkdown(doc, { ids: true }))).toEqual(doc);
  });

  test.each(["a\\*b", "c++", "&amp;", "&#35;", "<!--x-->", "<b>"])("the code language %j is kept", (language) => {
    const doc: Doc = { blocks: [{ id: "c", type: "code_block", attrs: { language }, content: [{ text: "x" }] }] };
    expect(read(toMarkdown(doc, { ids: true }))).toEqual(doc);
  });
});

describe("links beside suggestions", () => {
  test.each([["https://a.b/`c", undefined], ["https://a.b/c", "t`"], ["https://a.b/c", "<!-- t"], ["https://a.b/c", "<b"], ["a <b> `c", "`<!--`"]])("a link to %j titled %j hides no suggestion after it", (href, title) => {
    const doc: Doc = {
      blocks: [paragraph("p", { text: "x", marks: [link(href, title)] }, { text: " y " }, { text: "new `", marks: [inserted] }, { text: "code", marks: [{ type: "code" }, inserted] }, { text: "z" }, { text: "w", marks: [link(href, title), inserted] })],
    };
    expect(read(toMarkdown(doc, { ids: true }))).toEqual(doc);
  });

  test("a suggestion inside a reference link's label still finds the link's definition", () => {
    const span = "{++new++}{>>s:s1 a:user:ann<<}";
    for (const reference of [`[a ${span}]`, `[a ${span}][]`, `[a new][a ${span}]`]) {
      const back = read(`${reference}\n\n[a ${span}]: https://example.com\n`);
      expect(back.blocks[0]!.content!.map((inline) => inline.marks?.some((mark) => mark.type === "link" && mark.attrs?.href === "https://example.com")), reference).not.toContain(false);
      expect(back.blocks[0]!.content!.map((inline) => ("text" in inline ? inline.text : "")).join("")).toBe("a new");
    }
  });
});

const pieces = [
  "#", "##", " ", "\u00a0", "\t", "|", "\\", "`", "``", "*", "**", "_", "~", "~~", "[", "]", "(", ")", "<", ">", "&", "&amp;", "&#35;", "!", "{", "}", "{++", "++}", "{>>", "<<}", "{==", "==}", "-", "+", "1.", "2)",
  "a", "b", "é", "👍", '"', "'", "=", "===", "---", "<!--", "-->", "<b>", "</b>", "<br>", "http://a.b", ":", "\u2003", "\f", "\ufeff", "\u2028", "\r", "x_y", "[ ] ", "[x]", "$", "/", "](",
];

/** A document of one or a few blocks of one shape, all its text, attrs and URLs made of `pieces`. */
function awkwardDoc(random: () => number): Doc {
  let n = 0;
  const id = (): string => `i${n++}`;
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  const text = (): string => Array.from({ length: 1 + Math.floor(random() * 4) }, () => pick(pieces)).join("");
  const choices: (() => Mark)[] = [
    () => ({ type: "bold" }),
    () => ({ type: "italic" }),
    () => ({ type: "strike" }),
    () => ({ type: "code" }),
    () => ({ type: "superscript" }),
    () => link(`r/${text()}`, random() < 0.5 ? text() : undefined),
    () => ({ type: "insertion", attrs: { suggestion: "s1", author: { kind: "user", id: pick(["ann", "a`b", "a|b"]) } } }),
    () => ({ type: "comment", attrs: { thread: "t1" } }),
    () => ({ type: "note", attrs: { id: text() } }),
  ];
  const inlines = (): Inline[] =>
    normalizeInlines(
      Array.from({ length: Math.floor(random() * 4) }, (): Inline => {
        const marks = choices.filter(() => random() < 0.1).map((make) => make());
        const roll = random();
        const base: Inline = roll < 0.07 ? { type: "hard_break" } : roll < 0.17 ? { type: "mention", attrs: { id: text(), label: text() } } : { text: text() };
        return marks.length ? { ...base, marks } : base;
      }),
    );
  const line = (): Block => paragraph(id(), ...inlines());
  const item = (type: string, ...children: Block[]): Block => ({ id: id(), type, children });
  const shapes: (() => Block[])[] = [
    () => [line(), line()],
    () => [{ id: id(), type: "heading", attrs: { level: 1 + Math.floor(random() * 6) }, content: inlines() }],
    () => {
      const columns = [id(), id()];
      const row = (attrs?: Record<string, JsonValue>): Block => ({ id: id(), type: "table_row", ...(attrs ? { attrs } : {}), children: columns.map((column) => ({ ...item("table_cell", line()), attrs: { column } })) });
      return [{ id: id(), type: "table", children: [...columns.map((column) => ({ id: column, type: "table_column" })), row({ header: true }), row()] }];
    },
    () => [item(pick(["bullet_list", "ordered_list"]), item("list_item", line()), item("list_item", line(), line()))],
    () => [item("task_list", item("task_item", line()), { ...item("task_item", line()), attrs: { checked: true } })],
    () => [item("blockquote", line())],
    // A fence holds a carriage return only as a line ending.
    () => [{ id: id(), type: "code_block", ...(random() < 0.5 ? { attrs: { language: text().replace(/\s/g, "") || "js" } } : {}), content: [{ text: text().replace(/\r/g, "\n") }] }],
    () => [{ id: id(), type: "image", attrs: { src: `r/${text()}`, ...(random() < 0.6 ? { alt: text() } : {}), ...(random() < 0.5 ? { title: text() } : {}) } }],
    () => [{ id: id(), type: "aside", content: inlines() }],
  ];
  return { blocks: pick(shapes)() };
}

/** The document with each run's marks in one order: readers put them in the schema's. */
function withMarksInOrder(doc: Doc): Doc {
  const block = (from: Block): Block => ({
    ...from,
    ...(from.content ? { content: from.content.map((inline) => (inline.marks ? { ...inline, marks: [...inline.marks].sort((a, b) => markKey(a).localeCompare(markKey(b))) } : inline)) } : {}),
    ...(from.children ? { children: from.children.map(block) } : {}),
  });
  return { blocks: doc.blocks.map(block) };
}

describe("documents made of awkward pieces", () => {
  test("read back the same from Markdown and HTML", () => {
    for (let seed = 0; seed < propertyRuns() * 5; seed++) {
      const doc = awkwardDoc(seeded(seed));
      const expected = withMarksInOrder(doc);
      const markdown = toMarkdown(doc, { ids: true });
      expect(withMarksInOrder(read(markdown)), `seed ${seed}: ${markdown}`).toEqual(expected);
      const html = toHTML(doc, { suggestions: "markup" });
      const back = fromHTML(html, schema, { keepReviewMarks: true });
      expect(back.ok && withMarksInOrder(back.value), `seed ${seed}: ${html}`).toEqual(expected);
    }
  });
});
