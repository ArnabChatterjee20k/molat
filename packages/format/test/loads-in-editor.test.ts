// What the readers return, an editor loads, whatever names and attrs the text gives (#372).
import { describe, expect, test } from "vitest";
import { createSchema, defaultSchema, defaultSchemaSpec } from "@molat/engine";
import type { Block, Doc, SchemaSpec } from "@molat/engine";
import { loadInEditor } from "../../../test-support/editor-load.ts";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { fromHTML, fromMarkdown } from "../src/index.ts";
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

  test("an image without an address is left out, and what the fallback comment holds stays", () => {
    const read = (text: string) => shown(loaded(unwrap(fromMarkdown(text, defaultSchemaSpec))).blocks);
    expect(read("a\n\n<!-- block:image /-->\n\nb\n")).toEqual(["paragraph(a)", "paragraph(b)"]);
    expect(read("a\n\n<!-- block:image -->\nx\n<!-- /block:image -->\n")).toEqual(["paragraph(a)", "paragraph(x)"]);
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

describe("random text", () => {
  const types = [...Object.keys(defaultSchemaSpec.blocks), "nope"];
  // An image with other attrs but no address stays as it is, and doesn't load.
  const attrsOf = (type: string) => (type === "image" ? ["", ' {"src":"x"}', ' {"src":7}'] : ["", ' {"id":1}', ' {"level":9}', ' {"checked":7}']);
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
