// Custom blocks in Markdown and HTML (#142): a block's own line and rendition, declared attrs kept, unknown blocks kept.
import { describe, expect, test } from "vitest";
import { defineBlock } from "@molat/engine";
import type { Attrs, Block, BlockDefinitionInput, Doc, SchemaSpec } from "@molat/engine";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { unwrap } from "./docs.ts";
import { schema as baseSchema } from "./schema.ts";

const isPageUrl = (value: unknown): boolean => typeof value === "string" && value.length <= 2048 && /^https?:\/\/\S+$/.test(value);
const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A link card: a bare URL on a line of its own. It also has a title, which the line cannot hold. */
const cardInput: BlockDefinitionInput = {
  type: "embed",
  spec: { kind: "atom", attrs: { url: { validate: isPageUrl }, title: { default: null, validate: (value) => value === null || (typeof value === "string" && value.length <= 300) } } },
  toMarkdown: (block) => String(block.attrs?.url ?? ""),
  fromMarkdown: (line) => (isPageUrl(line) ? { url: line } : null),
  toHTML: (block) => `<p><a href="${escapeHtml(String(block.attrs?.url))}">${escapeHtml(String(block.attrs?.url))}</a></p>`,
};
const linkCard = defineBlock(cardInput);

/** A poll has no line form: it is written with the fallback syntax and keeps its declared attrs. */
const poll = defineBlock({
  type: "poll",
  spec: {
    kind: "atom",
    attrs: {
      question: { validate: (value) => typeof value === "string" && value.length <= 200 },
      choices: { default: [], validate: (value) => Array.isArray(value) && value.length <= 10 && value.every((choice) => typeof choice === "string") },
    },
  },
  toHTML: (block) => `<p>${escapeHtml(String(block.attrs?.question))}</p>`,
});

const blocks = [linkCard, poll];
const customSchema: SchemaSpec = {
  ...baseSchema,
  blocks: { ...baseSchema.blocks, list_item: { ...baseSchema.blocks.list_item!, children: [...baseSchema.blocks.list_item!.children!, "embed"] }, embed: linkCard.spec, poll: poll.spec, blockquote: { ...baseSchema.blocks.blockquote!, children: [...baseSchema.blocks.blockquote!.children!, "poll"] } },
  topLevel: [...baseSchema.topLevel, "poll"],
};

const embed = (id: string, url: string, title?: string): Block => ({ id, type: "embed", attrs: title === undefined ? { url } : { url, title } });
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });

describe("custom blocks in Markdown", () => {
  test("a bare URL line reads as the block when the blocks are given, and as a paragraph when they are not", () => {
    const text = "https://example.com/a\n";
    expect(unwrap(fromMarkdown(text, customSchema, { blocks, createId: () => "x1" })).blocks).toEqual([embed("x1", "https://example.com/a")]);
    expect(unwrap(fromMarkdown(text, customSchema, { createId: () => "x1" })).blocks[0]!.type).toBe("paragraph");
  });

  test("a line with other text, or a paragraph of several lines, stays a paragraph", () => {
    const text = "see https://example.com/a\n\nhttps://example.com/a\nhttps://example.com/b\n";
    expect(unwrap(fromMarkdown(text, customSchema, { blocks })).blocks.map((block) => block.type)).toEqual(["paragraph", "paragraph"]);
  });

  test("an embed is written as its line without ids, and by its type with them, and round-trips with its id", () => {
    const doc: Doc = { blocks: [paragraph("p1", "Before"), embed("e1", "https://example.com/a?x=1&y=2"), paragraph("p2", "After")] };
    expect(toMarkdown(doc, { blocks })).toBe("Before\n\nhttps://example.com/a?x=1&y=2\n\nAfter\n");
    const withIds = toMarkdown(doc, { ids: true, blocks });
    expect(withIds).toContain('<!-- block:embed b:e1 {"url":"https://example.com/a?x=1&y=2"} /-->');
    expect(unwrap(fromMarkdown(withIds, customSchema, { blocks }))).toEqual(doc);
  });

  test("a file that has the line with an id comment after it still reads as the block, with its id", () => {
    const written = "Before <!-- b:p1 -->\n\nhttps://example.com/a <!-- b:e1 -->\n\n- https://example.com/i <!-- b:l1/i1/e2 -->\n";
    const list: Block = { id: "l1", type: "bullet_list", children: [{ id: "i1", type: "list_item", children: [embed("e2", "https://example.com/i")] }] };
    expect(unwrap(fromMarkdown(written, customSchema, { blocks }))).toEqual({ blocks: [paragraph("p1", "Before"), embed("e1", "https://example.com/a"), list] });
  });

  test("an embed inside a quote and a list item round-trips", () => {
    const doc: Doc = {
      blocks: [
        { id: "q1", type: "blockquote", children: [embed("e1", "https://example.com/q")] },
        { id: "l1", type: "bullet_list", children: [{ id: "i1", type: "list_item", children: [embed("e2", "https://example.com/i")] }] },
      ],
    };
    const written = toMarkdown(doc, { ids: true, blocks });
    expect(unwrap(fromMarkdown(written, customSchema, { blocks }))).toEqual(doc);
  });

  test("attrs the line cannot hold are kept with the fallback syntax, with or without the blocks on read", () => {
    const doc: Doc = { blocks: [embed("e1", "https://example.com/a", "A title")] };
    const written = toMarkdown(doc, { ids: true, blocks });
    expect(written).toContain("<!-- block:embed");
    expect(unwrap(fromMarkdown(written, customSchema, { blocks }))).toEqual(doc);
    expect(unwrap(fromMarkdown(written, customSchema))).toEqual(doc);
  });

  test("a block with no line form keeps its declared attrs through the fallback syntax", () => {
    const doc: Doc = { blocks: [{ id: "poll1", type: "poll", attrs: { question: "Tea or coffee?", choices: ["tea", "coffee"] } }] };
    const written = toMarkdown(doc, { ids: true, blocks });
    expect(unwrap(fromMarkdown(written, customSchema, { blocks }))).toEqual(doc);
  });

  test("a custom block the document has but the options do not know survives the round trip", () => {
    const doc: Doc = { blocks: [embed("e1", "https://example.com/a"), { id: "g1", type: "gizmo", attrs: { size: 3, tags: ["a", "b"] }, extra: { rev: 2 } }] };
    const written = toMarkdown(doc, { ids: true, blocks: [poll] });
    expect(unwrap(fromMarkdown(written, customSchema, { blocks: [poll] }))).toEqual(doc);
  });

  test("a line that would not read back as the same block is written with the fallback syntax", () => {
    // A heading, a multi-line result, an id-like comment and a line that reads as other attrs.
    const lines = ["# https://example.com/a", "https://example.com/a\nhttps://example.com/b", "https://example.com/a <!-- x -->", "https://example.com/other"];
    for (const line of lines) {
      const odd = defineBlock({ ...cardInput, toMarkdown: () => line, fromMarkdown: (text) => ({ url: text.replace(/^# /, "").split(" ")[0]! }) });
      const doc: Doc = { blocks: [embed("e1", "https://example.com/a")] };
      const written = toMarkdown(doc, { blocks: [odd] });
      expect(written).toContain("<!-- block:embed");
      expect(unwrap(fromMarkdown(written, customSchema, { blocks: [odd], createId: () => "e1" }))).toEqual(doc);
    }
  });

  test("a definition that throws is skipped on read and on write", () => {
    const throwing = defineBlock({
      type: "embed",
      spec: cardInput.spec,
      toMarkdown: () => {
        throw new Error("no");
      },
      fromMarkdown: () => {
        throw new Error("no");
      },
    });
    const doc: Doc = { blocks: [embed("e1", "https://example.com/a")] };
    const written = toMarkdown(doc, { blocks: [throwing] });
    expect(unwrap(fromMarkdown(written, customSchema, { blocks: [throwing], createId: () => "e1" }))).toEqual(doc);
    expect(unwrap(fromMarkdown("https://example.com/a\n", customSchema, { blocks: [throwing] })).blocks[0]!.type).toBe("paragraph");
  });

  test("what fromMarkdown returns is checked like any attrs: an unsafe URL or an invalid value does not get in", () => {
    const withPrototype = JSON.parse('{"url":"https://example.com/ok"}') as Attrs;
    Object.setPrototypeOf(withPrototype, { polluted: true });
    const results: Record<string, unknown> = { a: { url: "javascript:alert(1)" }, b: { url: 5 }, c: [1], d: withPrototype };
    const hostile = defineBlock({ type: "embed", spec: cardInput.spec, fromMarkdown: (line) => (results[line] ?? null) as Attrs | null });
    for (const line of ["a", "b", "c"]) {
      const read = unwrap(fromMarkdown(`${line}\n`, customSchema, { blocks: [hostile] }));
      // The paragraph's text stays when what the definition returned does not fit the schema.
      expect(read.blocks).toEqual([{ id: expect.any(String), type: "paragraph", content: [{ text: line }] }]);
      expect(JSON.stringify(read)).not.toContain("javascript:");
    }
    const read = unwrap(fromMarkdown("d\n", customSchema, { blocks: [hostile] }));
    expect(read.blocks.map((block) => block.type)).toEqual(["embed"]);
    expect(JSON.stringify(read)).not.toContain("polluted");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("a line stays a paragraph where the parent does not take the block", () => {
    const strict: SchemaSpec = { ...baseSchema, blocks: { ...baseSchema.blocks, embed: linkCard.spec } };
    const read = unwrap(fromMarkdown("- https://example.com/a\n", strict, { blocks }));
    expect(JSON.stringify(read)).toContain('"text":"https://example.com/a"');
    expect(JSON.stringify(read)).not.toContain('"embed"');
  });

  test("a paragraph of text that a block would read as itself stays a paragraph through a round trip", () => {
    const counter = defineBlock({ type: "embed", spec: cardInput.spec, fromMarkdown: (line) => (/^\+\d+$/.test(line) ? { url: `https://example.com/${line.slice(1)}` } : null), toMarkdown: () => "+1" });
    for (const [definition, text] of [[linkCard, "https://example.com/a"], [linkCard, "https://example.com/a?x=1&y=2"], [counter, "+7"]] as const) {
      const text1 = (id: string): Block => paragraph(id, text);
      const doc: Doc = {
        blocks: [
          text1("p1"),
          { id: "q1", type: "blockquote", children: [text1("p2")] },
          { id: "l1", type: "bullet_list", children: [{ id: "i1", type: "list_item", children: [text1("p3")] }] },
        ],
      };
      for (const ids of [true, false]) {
        const written = toMarkdown(doc, { ids, blocks: [definition] });
        const read = unwrap(fromMarkdown(written, customSchema, { blocks: [definition], createId: ((n) => () => `g${++n}`)(0) }));
        const types = JSON.stringify(read).match(/"type":"[a-z_]+"/g);
        expect(types, written).toEqual(JSON.stringify(doc).match(/"type":"[a-z_]+"/g));
        if (ids) expect(read).toEqual(doc);
      }
    }
  });

  test("text a block would take stays text in every text block written with the fallback syntax", () => {
    const word = defineBlock({ type: "embed", spec: cardInput.spec, fromMarkdown: (line) => (/^[a-z]+$/.test(line) ? { url: `https://example.com/${line}` } : null) });
    const note = defineBlock({ type: "note", spec: { kind: "text" } });
    const noteSchema: SchemaSpec = { ...customSchema, blocks: { ...customSchema.blocks, note: note.spec }, topLevel: [...customSchema.topLevel, "note"] };
    const text = (value: string) => [{ text: value }];
    const doc: Doc = {
      blocks: [
        { id: "a1", type: "paragraph", attrs: { tone: "x" }, content: text("hello") },
        { id: "a2", type: "paragraph", extra: { rev: 1 }, content: text("https://example.com/a") },
        { id: "a3", type: "paragraph", content: text("hello") },
        { id: "a4", type: "note", content: text("https://example.com/a") },
        { id: "a5", type: "note", content: text("hello") },
        { id: "a6", type: "table", children: [{ id: "a7", type: "table_caption", content: text("https://example.com/a") }] },
      ],
    };
    for (const definitions of [[linkCard], [word], [linkCard, word]]) {
      const written = toMarkdown(doc, { ids: true, blocks: definitions });
      expect(unwrap(fromMarkdown(written, noteSchema, { blocks: definitions })), written).toEqual(doc);
    }
  });

  test("a paragraph whose first character is Markdown syntax reads back as the same inline content", () => {
    const anything = defineBlock({ type: "embed", spec: cardInput.spec, fromMarkdown: (line) => (line.length > 0 ? { url: "https://example.com/x" } : null) });
    const lines = ["!x", "[x", "*x", "#x", "1. x", "`x", "~x", "_x", "<x", "&x", "hello"];
    for (const line of lines) {
      const doc: Doc = { blocks: [paragraph("p1", line), paragraph("p2", `${line} ${line}`)] };
      const written = toMarkdown(doc, { ids: true, blocks: [anything] });
      expect(unwrap(fromMarkdown(written, customSchema, { blocks: [anything] })), written).toEqual(doc);
    }
    const figure = defineBlock({ type: "embed", spec: cardInput.spec, fromMarkdown: (line) => (/^!?\[[^\]]*\]\([^)]*\)$/.test(line) ? { url: "https://example.com/x" } : null) });
    const withImage: Doc = { blocks: [{ id: "p1", type: "paragraph", content: [{ text: "!" }, { text: "alt", marks: [{ type: "link", attrs: { href: "https://example.com/src" } }] }] }] };
    const written = toMarkdown(withImage, { ids: true, blocks: [figure] });
    expect(unwrap(fromMarkdown(written, customSchema, { blocks: [figure] }))).toEqual(withImage);
  });

  test("a paragraph starting with a backslash escape is written so no block takes it", () => {
    const star = defineBlock({ type: "embed", spec: cardInput.spec, fromMarkdown: (line) => (line.startsWith("\\*") ? { url: "https://example.com/s" } : null) });
    const doc: Doc = { blocks: [paragraph("p1", "*star")] };
    const written = toMarkdown(doc, { ids: true, blocks: [star] });
    expect(unwrap(fromMarkdown(written, customSchema, { blocks: [star] }))).toEqual(doc);
  });

  test("a block of a kind that is not an atom is never offered a line", () => {
    const callout = defineBlock({ type: "callout_box", spec: { kind: "container", children: ["paragraph"] }, fromMarkdown: () => ({}), toMarkdown: () => "x" });
    expect(unwrap(fromMarkdown("hello\n", customSchema, { blocks: [callout] })).blocks[0]!.type).toBe("paragraph");
  });
});

describe("custom blocks in HTML", () => {
  test("an embed is written with its rendition as content, and read back from its attrs", () => {
    const doc: Doc = { blocks: [embed("e1", "https://example.com/a?x=1&y=2", "T"), { id: "poll1", type: "poll", attrs: { question: "A < B?", choices: ["x"] } }] };
    const written = toHTML(doc, { blocks });
    expect(written).toContain('data-rendition');
    expect(written).toContain('<p><a href="https://example.com/a?x=1&amp;y=2">https://example.com/a?x=1&amp;y=2</a></p>');
    expect(written).toContain("<p>A &lt; B?</p>");
    expect(unwrap(fromHTML(written, customSchema))).toEqual(doc);
    // A reader that knows nothing of the type still keeps it as an atom.
    expect(unwrap(fromHTML(written, baseSchema)).blocks[1]).toEqual(doc.blocks[1]);
  });

  test("HTML written without the blocks is unchanged", () => {
    const doc: Doc = { blocks: [embed("e1", "https://example.com/a")] };
    expect(toHTML(doc)).not.toContain("data-rendition");
    expect(unwrap(fromHTML(toHTML(doc), customSchema))).toEqual(doc);
  });

  test("what is inside a rendition is ignored on read", () => {
    const html = '<div data-block-id="e1" data-type="embed" data-rendition data-attrs="{&quot;url&quot;:&quot;https://example.com/a&quot;}"><p>forged</p><script>x</script></div>';
    expect(unwrap(fromHTML(html, customSchema))).toEqual({ blocks: [embed("e1", "https://example.com/a")] });
  });

  test("a rendition that is not well-formed, or not safe, is left out and the block still round-trips", () => {
    const renditions = [
      "</div><p>escaped",
      "<p>open",
      '<a href="javascript:alert(1)">x</a>',
      '<a href="https://example.com/" onclick="x()">x</a>',
      "<script>alert(1)</script>",
      "<p>a</span></p>",
      "<!-- c -->",
      "<div/>",
      "text > more",
      "<p>x</p></p>",
      '<a href="https://example.com/" target="_blank" id="x">x</a>',
      '<a href="https://example.com/" ping="https://example.org/">x</a>',
      `${"<b>".repeat(33)}x${"</b>".repeat(33)}`,
      "",
    ];
    for (const rendition of renditions) {
      const odd = defineBlock({ ...cardInput, toHTML: () => rendition });
      const doc: Doc = { blocks: [embed("e1", "https://example.com/a"), paragraph("p1", "after")] };
      const written = toHTML(doc, { blocks: [odd] });
      expect(written, rendition).not.toContain("data-rendition");
      expect(unwrap(fromHTML(written, customSchema))).toEqual(doc);
    }
  });

  test("a toHTML that throws or returns a non-string is left out", () => {
    for (const toHTMLResult of [() => { throw new Error("no"); }, () => 5 as unknown as string]) {
      const odd = defineBlock({ ...cardInput, toHTML: toHTMLResult });
      const doc: Doc = { blocks: [embed("e1", "https://example.com/a")] };
      expect(unwrap(fromHTML(toHTML(doc, { blocks: [odd] }), customSchema))).toEqual(doc);
    }
  });

  test("a rendition inside a list item and a quote keeps the structure", () => {
    const doc: Doc = {
      blocks: [
        { id: "q1", type: "blockquote", children: [embed("e1", "https://example.com/q")] },
        { id: "l1", type: "bullet_list", children: [{ id: "i1", type: "list_item", children: [embed("e2", "https://example.com/i")] }] },
      ],
    };
    expect(unwrap(fromHTML(toHTML(doc, { blocks }), customSchema))).toEqual(doc);
  });
});
