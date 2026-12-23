// Images with a size, a place and a caption, in Markdown and HTML, ours and from elsewhere.
import { defaultSchemaSpec, type Attrs, type Block } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { unwrap } from "./docs.ts";

const picture = (attrs: Attrs): Block => ({ id: "i", type: "image", attrs: { src: "a.png", ...attrs } });
const after: Block = { id: "p", type: "paragraph", content: [{ text: "after" }] };
const readHTML = (html: string) => unwrap(fromHTML(html, defaultSchemaSpec));
/** What a piece of HTML reads as: an image as its attrs, text as its words. */
const shape = (html: string) => readHTML(html).blocks.map((block) => (block.type === "image" ? block.attrs : [block.type, (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "?")).join("")]));

const cases: readonly [string, Attrs][] = [
  ["an address only", {}],
  ["alt and a title", { alt: "Hills", title: "T" }],
  ["a size", { alt: "Hills", width: 320, height: 180 }],
  ["every option", { alt: "Hills", width: 320, height: 180, align: "center", caption: "A low sun" }],
  ["left, said outright", { align: "left" }],
  ["a caption alone, with characters HTML and Markdown read", { caption: `<b>1 & 2</b> *not* "bold" --> \\ \`c\` 'x' [l](u)` }],
  ["a place and an attr from a newer version", { align: "wide", caption: "C", later: { a: [1] } }],
  ["a caption with odd spacing", { caption: "two  spaces\nand a line " }],
  ["a caption of spaces", { caption: "  ", align: "right" }],
];

describe("an image reads back as it was written", () => {
  test.each(cases)("%s", (_name, attrs) => {
    const doc = { blocks: [picture(attrs), after] };
    expect(readHTML(toHTML(doc))).toEqual(doc);
    expect(unwrap(fromMarkdown(toMarkdown(doc, { ids: true }), defaultSchemaSpec))).toEqual(doc);
  });
});

describe("how an image is written", () => {
  test("Markdown stays plain without a size, a place or a caption", () => {
    expect(toMarkdown({ blocks: [picture({ alt: "Hills", title: "T" })] }).trim()).toBe(`![Hills](a.png "T")`);
    expect(toMarkdown({ blocks: [picture({ alt: "Hills", caption: "Low sun" })] })).toMatch(/^<img .*Low sun/);
  });

  test("HTML has a figure other apps read", () => {
    const html = toHTML({ blocks: [picture({ align: "right", caption: "1 < 2" })] });
    expect(html).toMatch(/^<figure style="text-align:right"><img [^>]*src="a.png"[^>]*><figcaption>1 &lt; 2<\/figcaption><\/figure>/);
    expect(toHTML({ blocks: [picture({ width: 320 })] })).not.toContain("<figure");
  });
});

describe("figures from elsewhere", () => {
  test.each<[string, string, unknown[]]>([
    ["a caption with formatting and lines", `<figure><img src="a.png"><figcaption>By <b>Ana</b><br><em>2026</em></figcaption></figure>`, [{ src: "a.png", caption: "By Ana 2026" }]],
    ["a caption with a link", `<figure style="text-align:right"><img src="a.png"><figcaption>By <a href="https://a.b">Ana</a></figcaption></figure>`, [{ src: "a.png", align: "right" }, ["paragraph", "By Ana"]]],
    ["a caption with something other than text in it", `<figure><img src="a.png"><figcaption>By <span data-atom="stamp">x</span></figcaption></figure>`, [{ src: "a.png" }, ["paragraph", "By ?"]]],
    ["a gallery of one picture", `<figure><figure><img src="a.png"><figcaption>Inner</figcaption></figure><figcaption>Gallery</figcaption></figure>`, [{ src: "a.png", caption: "Inner" }, ["paragraph", "Gallery"]]],
    ["one caption in our own attrs and another in the figure", `<figure data-type="image" data-attrs='{"src":"a.png","caption":"Own"}'><img src="a.png"><figcaption>Shown</figcaption></figure>`, [{ src: "a.png", caption: "Own" }, ["paragraph", "Shown"]]],
    ["an address we refuse in our own attrs", `<figure data-type="image" data-attrs='{"src":"javascript:alert(1)"}'><img src="a.png"><figcaption>Kept</figcaption></figure>`, [["paragraph", "Kept"]]],
    ["a caption above the picture", `<figure><figcaption>Above</figcaption><img src="a.png"></figure>`, [{ src: "a.png", caption: "Above" }]],
    ["a class that aligns it", `<figure class="wp-block-image aligncenter size-large"><img src="a.png"></figure>`, [{ src: "a.png", align: "center" }]],
    ["another app's class", `<figure class="image image-style-align-right"><img src="a.png" width="50"><figcaption>C</figcaption></figure>`, [{ src: "a.png", width: 50, align: "right", caption: "C" }]],
    ["two pictures", `<figure><img src="a.png"><img src="b.png"><figcaption>Both</figcaption></figure>`, [{ src: "a.png" }, { src: "b.png" }, ["paragraph", "Both"]]],
    ["a caption that is more than text", `<figure><img src="a.png"><figcaption><ul><li>x</li></ul></figcaption></figure>`, [{ src: "a.png" }, ["bullet_list", ""]]],
    ["code with a caption", `<figure><pre>x</pre><figcaption>Listing 1</figcaption></figure>`, [["code_block", "x"], ["paragraph", "Listing 1"]]],
    ["an empty caption", `<figure><img src="a.png"><figcaption> </figcaption></figure>`, [{ src: "a.png" }]],
    ["an address we refuse", `<figure><img src="javascript:alert(1)"><figcaption>Kept</figcaption></figure>`, [["paragraph", "Kept"]]],
  ])("%s", (_name, html, expected) => expect(shape(html)).toEqual(expected));
});

describe("figures too many or too deep", () => {
  const count = 9_000;
  test.each<[string, string, string]>([
    ["nested, never closed", "<figure><figcaption>".repeat(count), "too_deep"],
    ["nested around pictures", `<figure><img src="a.png">`.repeat(count), "too_deep"],
    ["as deep as they are read, around many lines", `${"<figure>".repeat(150)}${"<p>a</p>".repeat(15_000)}${"</figure>".repeat(150)}`, "read"],
    ["one caption after another", `<figure><img src="a.png">${"<figcaption>x</figcaption>".repeat(count)}</figure>`, "read"],
    ["one figure after another", `<figure class="align-center"><img src="a.png"><figcaption>x</figcaption></figure>`.repeat(2_400), "read"],
    ["a class with many words", `<figure class="${"align- ".repeat(count * 3)}"><img src="a.png"></figure>`, "read"],
    ["a class of many spaces", `<figure class="${" ".repeat(count * 20)}"><img src="a.png"></figure>`, "read"],
    ["a long caption", `<figure><img src="a.png"><figcaption>${"<b>x</b> ".repeat(count * 2)}</figcaption></figure>`, "read"],
  ])("%s", (_name, html, outcome) => {
    const { ms, value } = timeFastest(() => fromHTML(html, defaultSchemaSpec));
    expect(value.ok ? "read" : value.error.code).toBe(outcome);
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
