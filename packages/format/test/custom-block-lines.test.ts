// What a custom block's line can be read as (#622): whatever is registered, in whatever order, a written line
// never comes back as a different block.
import fc from "fast-check";
import { describe, expect, test } from "vitest";
import { defineBlock } from "@molat/engine";
import type { Attrs, Block, BlockDefinition, Doc, SchemaSpec } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { fromMarkdown, toMarkdown } from "../src/index.ts";
import { unwrap } from "./docs.ts";
import { schema as baseSchema } from "./schema.ts";

const isText = (value: unknown): boolean => typeof value === "string";

/** An atom block with one attr, `value`, written as `write(value)` and read from a line `read` gives a value for. */
function lineBlock(type: string, write: (value: string) => string, read: (line: string) => string | null, attr = "value"): BlockDefinition {
  return defineBlock({
    type,
    spec: { kind: "atom", attrs: { [attr]: { validate: isText } } },
    toMarkdown: (block) => write(String(block.attrs![attr])),
    fromMarkdown: (line) => {
      const value = read(line);
      return value === null ? null : { [attr]: value };
    },
  });
}

/** A schema with the definitions' types, allowed wherever a paragraph is. */
function schemaWith(definitions: readonly BlockDefinition[]): SchemaSpec {
  const types = definitions.map((definition) => definition.type);
  const blocks = Object.fromEntries(Object.entries(baseSchema.blocks).map(([type, spec]) => [type, spec.children?.includes("paragraph") ? { ...spec, children: [...spec.children, ...types] } : spec]));
  return { ...baseSchema, blocks: { ...blocks, ...Object.fromEntries(definitions.map((definition) => [definition.type, definition.spec])) }, topLevel: [...baseSchema.topLevel, ...types] };
}

const linkCard = lineBlock("link_card", (url) => url, (line) => (/^https?:\/\/\S+$/.test(line) ? line : null));
const video = lineBlock("video", (url) => url, (line) => (/^https:\/\/video\.example\/\S+$/.test(line) ? line : null));
const figure = lineBlock("figure", (src) => `![](${src})`, (line) => /^!\[[^\]]*\]\(([^)\s]*)[^)]*\)$/.exec(line)?.[1] ?? null);
/** Takes every line. */
const anyLine = lineBlock("any_line", (text) => text, (line) => line);

const atom = (id: string, type: string, value: string): Block => ({ id, type, attrs: { value } });
const paragraph = (id: string, text: string): Block => ({ id, type: "paragraph", content: [{ text }] });
const withoutIds = (blocks: readonly Block[]): unknown[] => blocks.map(({ id: _id, children, ...rest }) => ({ ...rest, ...(children ? { children: withoutIds(children) } : {}) }));
const list = (...children: Block[]): Block => ({ id: "l1", type: "bullet_list", children: [{ id: "i1", type: "list_item", children }] });

/** `doc` written with `writers` and read with `readers`, after checking that without ids it reads back the same but for the ids. */
function through(doc: Doc, writers: readonly BlockDefinition[], readers: readonly BlockDefinition[] = writers, schema = schemaWith([...new Map([...writers, ...readers].map((definition) => [definition.type, definition])).values()])): Doc {
  const plain = toMarkdown(doc, { blocks: writers });
  expect(withoutIds(unwrap(fromMarkdown(plain, schema, { blocks: readers })).blocks), plain).toEqual(withoutIds(doc.blocks));
  return unwrap(fromMarkdown(toMarkdown(doc, { ids: true, blocks: writers }), schema, { blocks: readers }));
}

describe("a custom block's line read back", () => {
  test("a line another custom block takes too is written so it reads as its own block, in either order", () => {
    const doc: Doc = { blocks: [atom("v1", "video", "https://video.example/1"), atom("c1", "link_card", "https://video.example/2"), atom("c2", "link_card", "https://example.com/3")] };
    const orders = [[linkCard, video], [video, linkCard]];
    for (const writers of orders) for (const readers of orders) expect(through(doc, writers, readers)).toEqual(doc);
    // The line stays for the one no other block takes.
    expect(toMarkdown(doc, { blocks: [linkCard, video] })).toContain("\nhttps://example.com/3\n");
  });

  test("an image a custom block would take stays an image", () => {
    const images: Attrs[] = [{ src: "https://example.com/a.png" }, { src: "a.png", alt: 'An "a" & <b>', title: 'T "q"' }, { src: "a b.png", alt: "x" }];
    for (const attrs of images) {
      const image = (id: string): Block => ({ id, type: "image", attrs });
      const doc: Doc = { blocks: [image("m1"), { id: "q1", type: "blockquote", children: [image("m2")] }, list(image("m3"), paragraph("p1", "after"))] };
      for (const blocks of [[figure], [anyLine], [linkCard, figure]]) expect(through(doc, blocks)).toEqual(doc);
      const read = unwrap(fromMarkdown(toMarkdown(doc, { blocks: [figure] }), schemaWith([figure]), { blocks: [figure] }));
      expect(read.blocks[0]).toEqual({ id: expect.any(String), type: "image", attrs });
    }
    expect(toMarkdown({ blocks: [{ id: "m1", type: "image", attrs: images[0]! }] }, { blocks: [linkCard] })).toBe("![](https://example.com/a.png)\n");
  });

  test("two definitions of one type that read a line differently leave it out", () => {
    const shout = lineBlock("video", (url) => url, (line) => line.toUpperCase());
    const doc: Doc = { blocks: [atom("v1", "video", "https://video.example/1")] };
    for (const blocks of [[video, shout], [shout, video]]) expect(through(doc, blocks)).toEqual(doc);
    expect(toMarkdown(doc, { blocks: [video, video] })).toBe("https://video.example/1\n");
  });

  test("a line that looks like a checkbox does not make its item a task", () => {
    for (const text of ["[ ] a", "[x] a", "[X]\ta", "[ ]", "[x]"]) {
      for (const doc of [{ blocks: [list(atom("a1", "any_line", text))] }, { blocks: [list(paragraph("p1", "x"), atom("a1", "any_line", text))] }, { blocks: [atom("a1", "any_line", text)] }]) {
        expect(through(doc, [anyLine])).toEqual(doc);
        // The same words as text.
        const asText: Doc = JSON.parse(JSON.stringify(doc).replace(/"type":"any_line","attrs":\{"value":("[^"]*")\}/g, '"type":"paragraph","content":[{"text":$1}]'));
        expect(through(asText, [anyLine])).toEqual(asText);
      }
    }
  });

  test("a line keeps its block however long the id path after it is", () => {
    const id = (name: string): string => name.padEnd(64, "x");
    let block = atom(id("a"), "any_line", "word ".repeat(190).trim());
    for (let level = 0; level < 30; level++) block = { id: id(`l${level}-`), type: "bullet_list", children: [{ id: id(`i${level}-`), type: "list_item", children: [block] }] };
    const doc: Doc = { blocks: [block] };
    expect(through(doc, [anyLine])).toEqual(doc);
  });

  test("a line with a character the reader replaces keeps it", () => {
    const doc: Doc = { blocks: [atom("a1", "any_line", "a\0b")] };
    expect(through(doc, [anyLine])).toEqual(doc);
  });

  test("text that ends like an id comment stays text", () => {
    const endsInBackslash = lineBlock("odd", (value) => value, (line) => (line.endsWith("\\") ? line : null));
    const doc: Doc = { blocks: [paragraph("p1", "a <!-- b:x -->")] };
    const read = unwrap(fromMarkdown(toMarkdown(doc, { blocks: [endsInBackslash] }), schemaWith([endsInBackslash]), { blocks: [endsInBackslash], createId: () => "p1" }));
    expect(read).toEqual(doc);
  });

  test("the text of a block the reader's schema has as a container is not offered to blocks", () => {
    const doc: Doc = { blocks: [{ id: "n1", type: "note", content: [{ text: "https://example.com/a" }] }] };
    const container: SchemaSpec = { ...schemaWith([linkCard]), blocks: { ...schemaWith([linkCard]).blocks, note: { kind: "container", children: ["paragraph", "link_card"] } }, topLevel: [...baseSchema.topLevel, "note"] };
    const read = unwrap(fromMarkdown(toMarkdown(doc, { ids: true, blocks: [linkCard] }), container, { blocks: [linkCard] }));
    expect(read.blocks[0]!.children).toEqual([{ id: expect.any(String), type: "paragraph", content: [{ text: "https://example.com/a" }] }]);
  });
});

// Random definitions: names and values from hostile input, line forms that overlap each other and Markdown's own,
// and readers that take more lines than their block writes.
const affixes = ["", "@", ":: ", "https://", "[", "[ ] ", "[x] ", "![](", "- ", "# ", "\\", "{>>", "&#104;", "a ", "| ", "`"];
const pieces = ["a", "b", " ", "https://a.b/c", ")", "]", "[ ] ", "![x](y)", "<!-- b:p9 -->", "<!--", "-->", "\n", "\r", "\0", "\uFFFD", "\u2028", "\\", "`", "*", "_", "<b>", "<", ">", "&amp;", "{++", "++}{>>s:1 a:b<<}", "---", "===", "|", "#", "1. ", "\u2E2E", "é", "\uD83D", "__proto__", '"'];
// No attr that holds a URL (`src`): those are checked, and dropped when unsafe (SPEC.md §7).
const typeNames = ["constructor", "video", "card", "tostring", "x", "note_1"];
const attrNames = ["value", "constructor", "toString", "hasOwnProperty", "title", "type"];

/** Lines that are Markdown syntax by themselves, or nearly. */
const wholeLines = ["[ ]", "[x]", "[ ] a", "---", "- ", "-", "+", "1.", "#", "===", "```", "~~~", ">", "|a|", "|-|", "[a]: b", "[a]", "![x](y)", "<b>", "</b>", "\\", "&#32;", "{>>x<<}"];
const valueArb = fc.oneof({ weight: 3, arbitrary: fc.array(fc.constantFrom(...pieces), { maxLength: 5 }).map((parts) => parts.join("")) }, { weight: 1, arbitrary: fc.constantFrom(...wholeLines) });
const formArb = fc.record({ attr: fc.constantFrom(...attrNames), prefix: fc.constantFrom(...affixes), suffix: fc.constantFrom("", ")", "]", "!", "\\"), takes: fc.constantFrom("own", "prefix", "any", "short", "throws") });
type Form = typeof formArb extends fc.Arbitrary<infer T> ? T : never;

function definitionOf(type: string, { attr, prefix, suffix, takes }: Form): BlockDefinition {
  const isOwn = (line: string): boolean => line.startsWith(prefix) && line.endsWith(suffix) && line.length >= prefix.length + suffix.length;
  return lineBlock(type, (value) => prefix + value + suffix, (line) => {
    if (isOwn(line)) return line.slice(prefix.length, line.length - suffix.length);
    if (takes === "throws") throw new Error("no");
    return takes === "any" || (takes === "prefix" && line.startsWith(prefix)) || (takes === "short" && line.length < 4) ? line : null;
  }, attr);
}

/** What a document's blocks hold: a custom block (which definition, which value), an image, text, or a container of those. */
type Shape = { kind: "custom"; index: number; value: string } | { kind: "image"; src: string; alt: string } | { kind: "text"; text: string } | { kind: "quote" | "list"; children: Shape[] };
const leafArb: fc.Arbitrary<Shape> = fc.oneof(
  fc.record({ kind: fc.constant("custom" as const), index: fc.nat(5), value: valueArb }),
  fc.record({ kind: fc.constant("image" as const), src: fc.constantFrom("a.png", "https://a.b/c", "a b)", "[ ] x"), alt: fc.constantFrom("", "x", "a]b", "*") }),
  fc.record({ kind: fc.constant("text" as const), text: fc.array(fc.constantFrom(...affixes, "a", "https://a.b/c", ")", "]", "![x](y)", "<!-- b:p9 -->", "\\"), { minLength: 1, maxLength: 4 }).map((parts) => parts.join("")).filter((text) => text !== "") }),
);
const containerArb: fc.Arbitrary<Shape> = fc.record({ kind: fc.constantFrom("quote" as const, "list" as const), children: fc.array(leafArb, { minLength: 1, maxLength: 3 }) });
/** Custom blocks alone and in containers: text and images are written as Markdown, which a block the writer didn't know may still take. */
const customArb: fc.Arbitrary<Shape> = fc.record({ kind: fc.constant("custom" as const), index: fc.nat(5), value: valueArb });
const customShapesArb = fc.array(fc.oneof(customArb, fc.record({ kind: fc.constantFrom("quote" as const, "list" as const), children: fc.array(customArb, { minLength: 1, maxLength: 3 }) })), { minLength: 1, maxLength: 5 });
const shapesArb = fc.array(fc.oneof({ weight: 3, arbitrary: leafArb }, { weight: 1, arbitrary: containerArb }), { minLength: 1, maxLength: 5 });

function docOf(shapes: readonly Shape[], definitions: readonly BlockDefinition[]): Doc {
  let next = 0;
  const id = (): string => `n${++next}`;
  const blockOf = (shape: Shape): Block => {
    switch (shape.kind) {
      case "custom": {
        const definition = definitions[shape.index % definitions.length]!;
        return { id: id(), type: definition.type, attrs: { [Object.keys(definition.spec.attrs!)[0]!]: shape.value } };
      }
      case "image":
        return { id: id(), type: "image", attrs: shape.alt === "" ? { src: shape.src } : { src: shape.src, alt: shape.alt } };
      case "text":
        return paragraph(id(), shape.text);
      case "quote":
        return { id: id(), type: "blockquote", children: shape.children.map(blockOf) };
      case "list":
        return { id: id(), type: "bullet_list", children: [{ id: id(), type: "list_item", children: shape.children.map(blockOf) }] };
    }
  };
  return { blocks: shapes.map(blockOf) };
}

const definitionsArb = fc.uniqueArray(fc.constantFrom(...typeNames), { minLength: 1, maxLength: 4 }).chain((types) => fc.tuple(...types.map((type) => formArb.map((form) => definitionOf(type, form)))));
const flat = (blocks: readonly Block[]): Block[] => blocks.flatMap((block) => [block, ...flat(block.children ?? [])]);

describe("random custom blocks (property)", () => {
  test("every block written reads back as itself, with the reader's blocks in any order", () => {
    fc.assert(
      fc.property(definitionsArb, shapesArb, fc.array(fc.nat(), { minLength: 4, maxLength: 4 }), fc.boolean(), (definitions, shapes, keys, ids) => {
        const doc = docOf(shapes, definitions);
        const readers = definitions.map((definition, index) => ({ definition, key: keys[index]! })).sort((a, b) => a.key - b.key).map(({ definition }) => definition);
        const written = toMarkdown(doc, { ids, blocks: definitions });
        const read = unwrap(fromMarkdown(written, schemaWith(definitions), { blocks: readers }));
        if (ids) expect(read, written).toEqual(doc);
        else expect(withoutIds(read.blocks), written).toEqual(withoutIds(doc.blocks));
      }),
      { numRuns: propertyRuns() },
    );
  });

  test("without ids, a reader that has only some of the blocks never reads one as another", () => {
    fc.assert(
      fc.property(definitionsArb, shapesArb, fc.nat(15), (definitions, shapes, kept) => {
        const doc = docOf(shapes, definitions);
        const types = new Set(definitions.map((definition) => definition.type));
        const customIn = (blocks: readonly Block[]): Block[] => flat(blocks).filter((block) => types.has(block.type));
        const readers = definitions.filter((_, index) => kept & (1 << index));
        const written = toMarkdown(doc, { blocks: definitions });
        const read = customIn(unwrap(fromMarkdown(written, schemaWith(definitions), { blocks: readers })).blocks);
        // The ones read as text or as an image are missing; the others are the document's own, in order.
        const readerTypes = new Set(readers.map((definition) => definition.type));
        let next = 0;
        for (const block of customIn(doc.blocks)) {
          const isRead = next < read.length && JSON.stringify(withoutIds([read[next]!])) === JSON.stringify(withoutIds([block]));
          if (isRead) next++;
          else expect(readerTypes.has(block.type), written).toBe(false);
        }
        expect(next, written).toBe(read.length);
      }),
      { numRuns: propertyRuns() },
    );
  });

  test("with ids, every custom block reads back as itself whatever blocks and types the reader has", () => {
    fc.assert(
      fc.property(definitionsArb, definitionsArb, customShapesArb, fc.nat(15), (definitions, readers, shapes, passed) => {
        const doc = docOf(shapes, definitions);
        // The writer may not have been given every block of the document either.
        const written = toMarkdown(doc, { ids: true, blocks: definitions.filter((_, index) => passed & (1 << index)) });
        expect(unwrap(fromMarkdown(written, schemaWith(readers), { blocks: readers })), written).toEqual(doc);
      }),
      { numRuns: propertyRuns() },
    );
  });
});
