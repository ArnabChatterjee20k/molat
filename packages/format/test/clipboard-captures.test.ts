// What real apps put on the clipboard, and the document each must become: fixtures/clipboard/README.md.
import { readdirSync, readFileSync } from "node:fs";
import type { Block } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { fromHTML, validateDoc } from "../src/index.ts";
import { unwrap } from "./docs.ts";
import { countingIds, schema } from "./schema.ts";

const folder = new URL("fixtures/clipboard/", import.meta.url);
const captured = (file: string): string => readFileSync(new URL(file, folder), "utf8");
const names = readdirSync(folder).filter((file) => file.endsWith(".html") && file !== "capture.html").map((file) => file.slice(0, -".html".length));

const read = (name: string) => unwrap(fromHTML(captured(`${name}.html`), schema, { createId: countingIds() }));
const everyBlock = (blocks: readonly Block[]): Block[] => blocks.flatMap((block) => [block, ...everyBlock(block.children ?? [])]);
/** A document's words in order: a block or an atom, such as a line break, ends a word. */
const wordsOf = (blocks: readonly Block[]): string[] =>
  everyBlock(blocks).map((block) => (block.content ?? []).map((inline) => ("text" in inline ? inline.text : " ")).join("")).join(" ").split(/\s+/).filter(Boolean);

describe("clipboard captures from real apps", () => {
  test.each(names)("%s becomes the expected document", async (name) => {
    const doc = read(name);
    expect(validateDoc(doc, schema)).toEqual({ ok: true, value: doc });
    await expect(`${JSON.stringify(doc, null, 2)}\n`).toMatchFileSnapshot(`fixtures/clipboard/${name}.json`);
  });

  // List markers are left out: the plain text spells them, a document doesn't.
  test.each(names)("%s keeps every word of the plain text, in order", (name) => {
    const isMarker = (word: string): boolean => /^(?:[•◦▪·o-]|\p{Co}|\d+[.)]|[a-z][.)])$/u.test(word);
    const plain = captured(`${name}.txt`).replace(/^\uFEFF/, "").split(/\s+/).filter((word) => word && !isMarker(word));
    expect(wordsOf(read(name).blocks).filter((word) => !isMarker(word))).toEqual(plain);
  });

  test("the NUL character LibreOffice ends its HTML with adds nothing", () => {
    expect(captured("libreoffice-writer.html").endsWith("\0")).toBe(true);
    expect(read("libreoffice-writer").blocks.at(-1)!.content).toEqual([{ text: "After the table." }]);
    expect(unwrap(fromHTML("<p>a\0b</p>\0", schema, { createId: countingIds() })).blocks).toEqual([{ id: "n1", type: "paragraph", content: [{ text: "ab" }] }]);
  });

  test("LibreOffice Writer keeps its lists, link, line break, code and merged cell", () => {
    const blocks = everyBlock(read("libreoffice-writer").blocks);
    const count = (type: string): number => blocks.filter((block) => block.type === type).length;
    expect({ bullets: count("bullet_list"), numbered: count("ordered_list"), items: count("list_item"), quotes: count("blockquote") }).toEqual({ bullets: 2, numbered: 2, items: 8, quotes: 1 });
    expect(blocks.find((block) => block.type === "code_block")!.content).toEqual([{ text: "const a = 1;\n  return a;" }]);
    const inlines = blocks.flatMap((block) => block.content ?? []);
    expect(inlines.flatMap((inline) => inline.marks ?? []).find((mark) => mark.type === "link")!.attrs).toEqual({ href: "https://example.com/roadmap?a=1&b=2" });
    expect(inlines.filter((inline) => !("text" in inline))).toHaveLength(1);
    expect(blocks.filter((block) => block.type === "table_cell" && block.attrs?.colspan === 2)).toHaveLength(1);
  });
});
