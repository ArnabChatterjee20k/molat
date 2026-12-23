// What the readers return, an editor loads, whatever names and attrs the text gives (#372).
import { describe, expect, test } from "vitest";
import { createSchema, defaultSchema, defaultSchemaSpec } from "@molat/engine";
import type { Block, Doc, Inline, SchemaSpec } from "@molat/engine";
import { loadInEditor } from "../../../test-support/editor-load.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { unwrap } from "./docs.ts";
import { seeded } from "./random.ts";

/** The document read, after an editor took it. */
function loaded(doc: Doc, spec: SchemaSpec = defaultSchemaSpec): Doc {
  const load = loadInEditor(doc, spec === defaultSchemaSpec ? defaultSchema : createSchema(spec));
  expect({ doc, load }).toMatchObject({ load: { ok: true } });
  return doc;
}

/** Types and text, one string per block. */
const shown = (blocks: readonly Block[]): string[] =>
  blocks.map((block) => `${block.type}(${block.children ? shown(block.children).join(" ") : (block.content ?? []).map((inline) => ("text" in inline ? inline.text + (inline.marks ?? []).map((mark) => `^${mark.type}`).join("") : `<${inline.type}>`)).join("")})`);

describe("names without an attr their type requires", () => {
  const named = (kind: string, type: string, attrs?: string) => `<span data-${kind}="${type}"${attrs ? ` data-attrs='${attrs}'` : ""}>x</span>`;

  test.each([
    ["a mention without an id", named("atom", "mention"), "a x b"],
    ["a mention whose id is a number", named("atom", "mention", '{"id":5}'), "a x b"],
    ["a mention without an id, in a span", `<span data-mark="highlight">${named("atom", "mention")} c</span>`, "a x c^highlight b"],
    ["a link without an address", named("mark", "link"), "a x b"],
    ["a link whose address is a number", named("mark", "link", '{"href":5}'), "a x b"],
  ])("%s keeps its text, in Markdown and HTML", (_name, inline, text) => {
    for (const doc of [fromMarkdown(`a ${inline} b\n`, defaultSchemaSpec), fromHTML(`<p>a ${inline} b</p>`, defaultSchemaSpec)]) {
      expect(shown(loaded(unwrap(doc)).blocks)).toEqual([`paragraph(${text})`]);
    }
  });

  test("an equation without TeX is left out, and what the fallback comment holds stays", () => {
    const read = (text: string) => shown(loaded(unwrap(fromMarkdown(text, defaultSchemaSpec))).blocks);
    expect(read("a\n\n<!-- block:math_block -->\nx\n<!-- /block:math_block -->\n")).toEqual(["paragraph(a)", "paragraph(x)"]);
    expect(read("a\n\n<!-- block:math_block -->\n<!-- block:table_cell -->\n<!-- /block:math_block -->\n")[0]).toBe("paragraph(a)");
  });

  test("an image without an address is left out, and what the fallback comment holds stays", () => {
    const read = (text: string) => shown(loaded(unwrap(fromMarkdown(text, defaultSchemaSpec))).blocks);
    expect(read("a\n\n<!-- block:image /-->\n\nb\n")).toEqual(["paragraph(a)", "paragraph(b)"]);
    expect(read("a\n\n<!-- block:image -->\nx\n<!-- /block:image -->\n")).toEqual(["paragraph(a)", "paragraph(x)"]);
  });

  test("an image without an address around a table cell is left out, and the cell's text stays", () => {
    const read = (inside: string) => shown(loaded(unwrap(fromMarkdown(`a\n\n<!-- block:image -->\n${inside}\n<!-- /block:image -->\n`, defaultSchemaSpec))).blocks);
    expect(read("<!-- block:table_cell -->\nx\n<!-- /block:table_cell -->")).toEqual(["paragraph(a)", "paragraph(x)"]);
    expect(read("<!-- block:table_cell /-->")).toEqual(["paragraph(a)", "paragraph()"]);
  });

  test("a block with other attrs is kept, so what it says isn't lost unseen", () => {
    const { blocks } = unwrap(fromMarkdown('<!-- block:image {"alt":"A chart"} /-->\n', defaultSchemaSpec));
    expect(blocks).toEqual([{ id: expect.any(String), type: "image", attrs: { alt: "A chart" } }]);
    expect(loadInEditor({ blocks }, defaultSchema)).toEqual({ ok: false, code: "schema_violation" });
  });

  test("a text block or container of a custom schema gives way to what it holds", () => {
    const spec: SchemaSpec = {
      ...defaultSchemaSpec,
      blocks: { ...defaultSchemaSpec.blocks, note: { kind: "text", attrs: { by: {} } }, panel: { kind: "container", children: ["paragraph"], attrs: { by: {} } } },
      topLevel: [...defaultSchemaSpec.topLevel, "note", "panel"],
    };
    const text = "<!-- block:note text -->\none\n<!-- /block:note -->\n\n<!-- block:panel -->\ntwo\n\nthree\n<!-- /block:panel -->\n";
    expect(shown(loaded(unwrap(fromMarkdown(text, spec)), spec).blocks)).toEqual(["paragraph(one)", "paragraph(two)", "paragraph(three)"]);
  });
});

describe("text in a block of unknown type is kept as written", () => {
  const content: Inline[] = [
    { text: "see " },
    { text: "z", marks: [{ type: "link", attrs: { page: "p1" } }] },
    { text: " and " },
    { text: "c", marks: [{ type: "highlight", attrs: { color: 7 } }] },
    { type: "mention", attrs: { user: "u7" } },
    { type: "mention", attrs: { id: 5, label: "Ann" } },
  ];
  const aside: Block = { id: "x", type: "aside", content };

  test.each<[string, Doc]>([
    ["at the top", { blocks: [aside] }],
    ["in a quote", { blocks: [{ id: "q", type: "blockquote", children: [aside] }] }],
    ["in a container of unknown type", { blocks: [{ id: "q", type: "columns", children: [aside, { id: "p", type: "paragraph", content: [{ text: "x" }] }] }] }],
  ])("%s, through Markdown and HTML, and an editor loads it", (_name, doc) => {
    loaded(doc);
    expect(unwrap(fromMarkdown(toMarkdown(doc, { ids: true }), defaultSchemaSpec))).toEqual(doc);
    expect(unwrap(fromHTML(toHTML(doc), defaultSchemaSpec))).toEqual(doc);
  });

  test("the next known block is checked again, and an unsafe address still goes", () => {
    const unsafe: Block = { id: "u", type: "aside", content: [{ text: "z", marks: [{ type: "link", attrs: { href: "javascript:1" } }] }] };
    const doc: Doc = { blocks: [aside, unsafe, { id: "p", type: "paragraph", content }] };
    for (const read of [unwrap(fromMarkdown(toMarkdown(doc, { ids: true }), defaultSchemaSpec)), unwrap(fromHTML(toHTML(doc), defaultSchemaSpec))]) {
      expect(loaded(read).blocks.slice(0, 2)).toEqual([aside, { ...unsafe, content: [{ text: "z" }] }]);
      expect(shown(read.blocks.slice(2))[0]).toMatch(/^paragraph\(see z and c/);
    }
  });
});

test("text that only a block without its required attr can hold stays in that block", () => {
  const spec: SchemaSpec = {
    ...defaultSchemaSpec,
    blocks: { ...defaultSchemaSpec.blocks, deck: { kind: "container", children: ["card"] }, card: { kind: "container", children: ["paragraph"], attrs: { by: {} } } },
    topLevel: [...defaultSchemaSpec.topLevel, "deck"],
  };
  const text = (inside: string) => `<!-- block:deck -->\n${inside}\n<!-- /block:deck -->\n\nend\n`;
  for (const inside of ["important text", "<!-- block:card -->\nimportant text\n<!-- /block:card -->"]) {
    const doc = unwrap(fromMarkdown(text(inside), spec));
    expect(shown(doc.blocks)).toEqual(["deck(card(paragraph(important text)))", "paragraph(end)"]);
    expect(loadInEditor(doc, createSchema(spec))).toMatchObject({ ok: false, code: "schema_violation" });
  }
});

describe("random text", () => {
  const types = [...Object.keys(defaultSchemaSpec.blocks), "nope"];
  // An image, a video, a sound or a file with other attrs but no address, or an equation without its TeX, stays as it is, and doesn't load.
  const attrsOf = (type: string) => (["image", "video_player", "audio_player", "file_download"].includes(type) ? ["", ' {"src":"x"}', ' {"src":7}'] : type === "math_block" ? ["", ' {"tex":"x"}', ' {"tex":7}'] : ["", ' {"id":1}', ' {"level":9}', ' {"checked":7}']);
  const inlines = [...Object.keys(defaultSchemaSpec.marks).map((type) => `<span data-mark="${type}">`), ...Object.keys(defaultSchemaSpec.atoms).map((type) => `<span data-atom="${type}">`), "</span>", "a", "**b**", "![x](y)", "[l](m)"];
  const markdown = [
    ...types.flatMap((type) => [...attrsOf(type).map((attr) => `<!-- block:${type}${attr} -->`), `<!-- /block:${type} -->`, `<!-- block:${type} /-->`]),
    ...["- a", "  b", "1. a", "", "", "```", "> q", "# h", "---", "| a | b |", "| - | - |", "<table><tr><td>x", "</td></tr></table>", "- [ ] t"],
    ...inlines,
  ];
  const html = [
    ...types.flatMap((type) => attrsOf(type).map((attr) => `<div data-type="${type}"${attr && ` data-attrs='${attr.trim()}'`}>`)),
    ...["</div>", "</div>", "<p>", "</p>", "<ul>", "</ul>", "<li>", "<table>", "<tr>", "<td colspan=3>", "</table>", "<h1>", "<blockquote>", "</blockquote>", "<img src=a>", "<img>", "<pre>", "</pre>", "<br>", '<a href="x">'],
    ...inlines,
  ];

  test.each([
    ["Markdown", fromMarkdown, markdown, "\n"],
    ["HTML", fromHTML, html, ""],
  ] as const)("%s made of names, attrs and markup in any order", (_name, read, pieces, separator) => {
    const random = seeded(372);
    for (let i = 0; i < propertyRuns() * 5; i++) {
      const text = `a${separator}${separator}${Array.from({ length: 1 + Math.floor(random() * 8) }, () => pieces[Math.floor(random() * pieces.length)]).join(separator)}`;
      for (const keepReviewMarks of [true, false]) {
        const doc = unwrap(read(text, defaultSchemaSpec, { keepReviewMarks }));
        const load = loadInEditor(doc, defaultSchema);
        if (!load.ok) expect({ text, load }).toMatchObject({ load: { ok: true } });
      }
    }
  });
});
