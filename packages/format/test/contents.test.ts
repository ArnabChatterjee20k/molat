// A table of contents in Markdown and HTML.
import { defaultSchema, type Block } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { block, doc, li, p, t, ul, unwrap } from "./docs.ts";
import { countingIds, schema } from "./schema.ts";

const spec = defaultSchema.spec;
const read = (markdown: string, readSchema = spec) => unwrap(fromMarkdown(markdown, readSchema, { createId: countingIds() })).blocks;
const toc = (attrs?: Block["attrs"]): Block => ({ id: "toc", type: "table_of_contents", ...(attrs ? { attrs } : {}) });
const heading = (id: string, level: number, text: string): Block => ({ id, type: "heading", attrs: { level }, content: [{ text }] });

describe("in Markdown", () => {
  test("is [TOC], with its depth when that isn't 3", () => {
    expect(toMarkdown(doc(toc()))).toBe("[TOC]\n");
    expect(toMarkdown(doc(toc()), { ids: true })).toBe("[TOC] <!-- b:toc -->\n");
    expect(toMarkdown(doc(toc({ depth: 2 })))).toContain('"depth":2');
  });

  test("reads what other tools write, alone on a line only", () => {
    for (const line of ["[TOC]", "[toc]", "[[_TOC_]]"]) expect(read(`a\n\n${line}\n\nb`).map((b) => b.type), line).toEqual(["paragraph", "table_of_contents", "paragraph"]);
    for (const text of ["See [TOC]", "[TOC] below", "[TOC]\nmore", "\\[TOC]", "`[TOC]`"]) expect(read(text).map((b) => b.type), text).toEqual(["paragraph"]);
    const { table_of_contents: _none, ...blocks } = spec.blocks;
    expect(read("[TOC]", { ...spec, blocks })).toMatchObject([{ type: "paragraph", content: [{ text: "[TOC]" }] }]);
  });

  test("every depth and place reads back as it was, as does text that looks like one", () => {
    const [line] = read("[toc]\n\n[toc]: https://a.b/contents\n");
    expect(line).toMatchObject({ type: "paragraph", content: [{ text: "toc", marks: [{ type: "link", attrs: { href: "https://a.b/contents" } }] }] });
    const quoted = [toc(), toc({ depth: 1 }), toc({ depth: 6 }), p(t("[TOC]")), p(t("[[_TOC_]]")), p(t("[toc]", { type: "bold" }))];
    for (const inside of quoted) {
      for (const blocks of [[inside], [p(t("a")), inside, p(t("b"))], [block("blockquote", [inside])], [ul(li(p(t("a")), inside))], [ul(li(inside))], [block("callout", [inside], { tone: "tip" })]]) {
        const before = doc(...blocks);
        const withIds = toMarkdown(before, { ids: true });
        expect(unwrap(fromMarkdown(withIds, schema)), withIds).toEqual(before);
        const plain = toMarkdown(before);
        expect(toMarkdown(unwrap(fromMarkdown(plain, schema))), plain).toBe(plain);
        expect(plain.includes("paragraph"), plain).toBe(false);
        expect(unwrap(fromHTML(toHTML(before), schema))).toEqual(before);
      }
    }
  });
});

describe("in HTML", () => {
  test("is a list of links that work in a browser, read back as the block alone", () => {
    const before = doc(toc(), heading("a", 1, "One & <two>"), heading("b-2", 2, "Three"), heading("d", 4, "Deep"), heading("c", 1, "Four"));
    const html = toHTML(before);
    expect(html).toContain('<nav data-block-id="toc" data-type="table_of_contents" data-rendition><ul><li><a href="#a">One &amp; &lt;two&gt;</a><ul><li><a href="#b-2">Three</a></li></ul></li><li><a href="#c">Four</a></li></ul></nav>');
    expect(html.match(/ id="[^"]*"/g)).toEqual([' id="a"', ' id="b-2"', ' id="c"']);
    expect(unwrap(fromHTML(html, schema))).toEqual(before);
    expect(toHTML(doc(heading("a", 1, "One")))).not.toContain(" id=");
  });

  test("is written in bounded time, however many there are", () => {
    const blocks: Block[] = [];
    for (let i = 0; i < 8_000; i++) blocks.push(heading(`h${i}`, 1, `H ${i}`), { ...toc({ depth: (i % 6) + 1 }), id: `t${i}` });
    let html = "";
    expect(timeFastest(() => (html = toHTML({ blocks }))).ms).toBeLessThan(timeBudgetMs());
    expect(html.match(/<li>/g)).toHaveLength(5_000);
  });
});
