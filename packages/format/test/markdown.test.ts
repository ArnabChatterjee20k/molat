import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { createEditor, defaultSchemaSpec } from "@molat/engine";
import { fromMarkdown, toHTML, toMarkdown, validateDoc } from "../src/index.ts";
import { block, br, code, doc, everything, h, hr, image, li, link, mention, ol, p, t, table, task, ul, withoutIds , unwrap } from "./docs.ts";
import { randomDoc, seeded } from "./random.ts";
import { countingIds, schema } from "./schema.ts";

const readMarkdown = (...args: Parameters<typeof fromMarkdown>) => unwrap(fromMarkdown(...args));

const roundTrip = (d: ReturnType<typeof doc>) => readMarkdown(toMarkdown(d, { ids: true }), schema);

describe("toMarkdown", () => {
  test("writes Molat Markdown: every block's id in a comment, containers as paths", async () => {
    await expect(toMarkdown(everything(), { ids: true })).toMatchFileSnapshot("fixtures/everything.md");
  });

  test("writes plain Markdown without ids", async () => {
    await expect(toMarkdown(everything())).toMatchFileSnapshot("fixtures/everything.plain.md");
  });
});

describe("doc → Molat Markdown → doc", () => {
  test("gives back the same document, ids included", () => {
    const d = everything();
    expect(validateDoc(d, schema).ok).toBe(true);
    expect(roundTrip(d)).toEqual(d);
  });

  test("without ids, gives back the same document with fresh ids", () => {
    const d = everything();
    expect(withoutIds(readMarkdown(toMarkdown(d), schema))).toEqual(withoutIds(d));
  });

  test.each([
    ["bold ending in a space", doc(p(t("bold ", "bold"), t("after")))],
    ["flanking punctuation", doc(p(t("a"), t('"q"', "bold"), t("c")))],
    ["italic inside a word", doc(p(t("un"), t("believ", "italic"), t("able")))],
    ["bold and italic overlapping", doc(p(t("a", "bold"), t("b", "bold", "italic"), t("c", "italic")))],
    ["code with backticks", doc(p(t("``a` b", "code"), t(" and "), t("` x `", "code")))],
    ["code next to bold code", doc(p(t("a", "bold", "code"), t("b", "code")))],
    ["Markdown syntax as text", doc(p(t("# not a heading")), p(t("- not a list")), p(t("1. not a list")), p(t("> not a quote")), p(t("*a* _b_ `c` [d](e) <b>f</b> &amp; ~g~ | h \\ i")))],
    ["snake_case and URLs stay text", doc(p(t("snake_case_name at https://molat.dev and www.molat.dev")))],
    ["spaces at the edges", doc(p(t("  two leading, trailing  ")), p(t("\tтаб")))],
    ["hard breaks, also last and with marks", doc(p(t("a"), br, t(" b", "bold"), { type: "hard_break", marks: [{ type: "bold" }] }, t("c"), br))],
    ["link with title, parens and spaces", doc(p(t("x", link("https://a.b/(c) d", 'say "hi"'))))],
    ["link next to link", doc(p(t("a", link("https://a")), t("b", link("https://b"))))],
    ["overlapping comments", doc(p(t("a", { type: "note", attrs: { id: "c1" } }), t("b", { type: "note", attrs: { id: "c1" } }, { type: "note", attrs: { id: "c2" } }), t("c", { type: "note", attrs: { id: "c2" } })))],
    ["mention with marks and code", doc(p({ ...mention("u1", "Ann"), marks: [{ type: "bold" }, { type: "code" }] }))],
    ["emoji, some of many code points, in text, marks and a heading", doc(p(t("Hi 👋🏽 "), t("❤️👩‍💻", "bold"), t(" 1️⃣🇫🇷")), h(2, t("🚀 Launch 🏴󠁧󠁢󠁳󠁣󠁴󠁿")))],
    ["empty paragraphs and heading", doc(p(), h(2), ul(li(p())), block("task_list", [task(true, p())]))],
    ["heading ending in #", doc(h(3, t("Issue #")), h(1, t("C#")))],
    ["code blocks", doc(code(""), code("```\ninner\n```"), code("\n\nlead"), code("x", "c++"))],
    ["a rule first in a list item", doc(ul(li(hr(), p(t("after")))))],
    ["adjacent lists of one kind", doc(ul(li(p(t("a")))), ul(li(p(t("b")))), block("task_list", [task(false, p(t("c")))]), ol(undefined, li(p(t("d")))), ol(undefined, li(p(t("e")))))],
    ["deep nesting", doc(block("blockquote", [ol(2, li(p(t("a")), block("blockquote", [code("q", "sh")]), ul(li(p(t("b")), hr()))))]))],
    ["images", doc(image({ src: "a b.png" }), image({ src: "c.png", alt: "", title: "" }), image({ src: "d.png", width: "50%", height: "12" }), image({ src: "e.png", alt: "x [y]", title: "t" }))],
    ["a table cell with two paragraphs (fallback)", doc(block("table", [block("table_row", [block("table_header", [p(t("a")), p(t("b"))])])]))],
    ["a table with a | and a hard break", doc(table(["a|b", "c"], ["d", "e"]))],
    ["blocks with attrs Markdown lacks (fallback)", doc({ id: "q1", type: "paragraph", attrs: { align: "center" }, content: [t("centered")] }, block("bullet_list", [p(t("not an item"))]))],
    ["a mention with a space after it at the end of a line, as the menu inserts it", doc(p(t("Ask "), mention("u1", "Ada Lovelace"), t(" ")), p(mention("u2", '<img src=x onerror="a()"> "q" \\ & 你好 🚀'), t(" and "), mention("u3", "[x](y)")))],
    ["an atom label with Markdown in it", doc(p(mention("u1", "a`b *c* </span>"), t(" x `y` z")))],
    ["ids with dashes and underscores", doc({ id: "-", type: "paragraph", content: [t("a")] }, { id: "a--b", type: "paragraph", content: [t("b")] }, { id: "_x_", type: "paragraph", content: [t("c")] })],
    ["a multi-line text block written with the fallback", doc({ id: "c1", type: "code_block", attrs: { language: "objective c" }, content: [t("a\n\n  b\n")] })],
    ["an image whose src and alt have newlines", doc(image({ src: "a\nb.png", alt: "two\nlines" }))],
    ["unknown block types (fallback)", doc(block("callout", [p(t("a")), ul(li(p(t("b"))))], { tone: "x'y\"z" }), { id: "e1", type: "embed", attrs: { url: "u" } })],
  ])("%s", (_name, d) => {
    const fitted = readMarkdown(toMarkdown(d, { ids: true }), schemaFor(d));
    expect(fitted).toEqual(d);
  });

  test("random documents", () => {
    const random = seeded(7);
    for (let i = 0; i < propertyRuns(); i++) {
      const d = randomDoc(random);
      const markdown = toMarkdown(d, { ids: true });
      const back = readMarkdown(markdown, schema);
      if (JSON.stringify(back) !== JSON.stringify(d)) expect({ markdown, back }).toEqual({ markdown, back: d });
    }
  }, 120_000);
});

/** The test schema, plus the attrs and loose shapes the fallback cases use. */
function schemaFor(d: ReturnType<typeof doc>) {
  const usesExtras = JSON.stringify(d).includes('"align"') || JSON.stringify(d).includes("not an item");
  if (!usesExtras) return schema;
  return {
    ...schema,
    blocks: {
      ...schema.blocks,
      paragraph: { kind: "text" as const, attrs: { align: { default: null } } },
      bullet_list: { kind: "container" as const, children: ["list_item", "paragraph"] },
    },
  };
}

describe("fromMarkdown reads what agents write", () => {
  const read = (markdown: string) => readMarkdown(markdown, schema, { createId: countingIds() });

  test("gives blocks without an id a fresh one", () => {
    expect(read("# Title\n\nText <!-- b:keep -->\n")).toEqual(doc(
      { id: "n1", type: "heading", attrs: { level: 1 }, content: [t("Title")] },
      { id: "keep", type: "paragraph", content: [t("Text")] },
    ));
  });

  test("keeps the first of two blocks with the same id (a copied line)", () => {
    const blocks = read("a <!-- b:p1 -->\n\nb <!-- b:p1 -->\n").blocks;
    expect(blocks.map((b) => b.id)).toEqual(["p1", "n1"]);
  });

  test("matches id paths from the inside out, so a shortened path still finds its blocks", () => {
    const d = read("- one <!-- b:i1/p1 -->\n- two <!-- b:l9/x/i2/p2 -->\n");
    expect(d.blocks[0]).toMatchObject({ id: "n1", children: [{ id: "i1", children: [{ id: "p1" }] }, { id: "i2", children: [{ id: "p2" }] }] });
  });

  test("accepts loose spacing in id comments and an id comment on the line before a block", () => {
    const d = read("<!--b:list-->\n- item <!--  b: i / p  -->\n\n<!-- b:rule -->\n***\n");
    expect(d.blocks.map((b) => b.id)).toEqual(["list", "rule"]);
    expect(d.blocks[0]!.children![0]).toMatchObject({ id: "i", children: [{ id: "p" }] });
  });

  test("reads setext headings, soft line breaks, reference links and raw HTML", () => {
    const d = read("Title\n=====\n\nwrapped\nline [ref][r] and <https://a.b>\n\n[r]: https://r.example \"R\"\n\n<div><b>bold</b> <em>em</em></div>\n");
    expect(withoutIds(d)).toEqual(withoutIds(doc(
      h(1, t("Title")),
      p(t("wrapped line "), t("ref", link("https://r.example", "R")), t(" and "), t("https://a.b", link("https://a.b"))),
      p(t("bold", "bold"), t(" "), t("em", "italic")),
    )));
  });

  test("drops unsafe URLs, also when they come through data-attrs or the fallback syntax", () => {
    const d = read(`<span data-mark="link" data-attrs='{"href":"javascript:alert(1)"}'>x</span> <img src="a.png" data-attrs='{"src":"javascript:x"}'>\n\n<!-- block:image {"src":"vbscript:x"} /-->\n`);
    expect(withoutIds(d)).toEqual(withoutIds(doc(p(t("x")))));
  });

  test("leaves out a non-portable id in a path without shifting the others", () => {
    const d = { blocks: [{ id: "l 1", type: "bullet_list", children: [{ id: "i1", type: "list_item", children: [{ id: "p1", type: "paragraph", content: [t("a")] }] }] }] };
    const back = readMarkdown(toMarkdown(d, { ids: true }), schema, { createId: countingIds() });
    expect(back.blocks[0]).toMatchObject({ id: "n1", children: [{ id: "i1", children: [{ id: "p1" }] }] });
    const middle = { blocks: [{ id: "l1", type: "bullet_list", children: [{ id: "i 1", type: "list_item", children: [{ id: "p1", type: "paragraph", content: [t("a")] }] }] }] };
    const back2 = readMarkdown(toMarkdown(middle, { ids: true }), schema, { createId: countingIds() });
    expect(back2.blocks[0]).toMatchObject({ id: "n1", children: [{ id: "n2", children: [{ id: "p1" }] }] });
  });

  test("reads fallback blocks whose type has dots or colons", () => {
    const d = { blocks: [{ id: "x", type: "ext.box", children: [{ id: "p", type: "paragraph", content: [t("in")] }] }] };
    const extended = { ...schema, topLevel: [...schema.topLevel, "ext.box"], blocks: { ...schema.blocks, "ext.box": { kind: "container" as const, children: ["paragraph"] } } };
    expect(readMarkdown(toMarkdown(d, { ids: true }), extended)).toEqual(d);
  });

  test("drops javascript: links and images", () => {
    const d = read("[x](javascript:alert(1)) ![y](javascript:alert(1)) <a href=\" JAVASCRIPT:x\">z</a>\n");
    expect(withoutIds(d)).toEqual(withoutIds(doc(p(t("x  z")))));
  });

  test("fits known content to the schema: code blocks plain, a block where its parent can't hold it unwrapped", () => {
    const d = read("<!-- block:code_block text -->\n**b**\n<!-- /block:code_block -->\n\n<!-- block:table_cell -->\nc\n<!-- /block:table_cell -->\n");
    expect(withoutIds(d)).toEqual(withoutIds(doc(code("b"), p(t("c")))));
    expect(validateDoc(d, schema).ok).toBe(true);
  });

  test("a list mixing tasks and plain items reads as a task list", () => {
    const d = read("- [x] done\n- plain\n");
    expect(withoutIds(d)).toEqual(withoutIds(doc(block("task_list", [task(true, p(t("done"))), task(false, p(t("plain")))]))));
  });
});

test("a numbered checklist that doesn't start at 1 reads as a task list the schema allows", () => {
  const read = unwrap(fromMarkdown("3. [x] done\n4. plain\n", defaultSchemaSpec));
  const editor = createEditor({ doc: { blocks: [{ id: "p", type: "paragraph", content: [] }] } });
  expect(editor.apply({ ops: [{ type: "insert_block", parentId: null, index: 1, block: read.blocks[0]! }], actor: editor.actor }).ok).toBe(true);
  expect(withoutIds(read)).toEqual(withoutIds(doc(block("task_list", [task(true, p(t("done"))), task(false, p(t("plain")))]))));
});

describe("headings with the default schema", () => {
  const titles = [1, 2, 3, 4, 5, 6].map((level) => `${"#".repeat(level)} Title ${level}`);

  test("each level reads and writes back as the same Markdown, with and without ids", () => {
    const source = `${titles.join("\n\n")}\n`;
    const plain = unwrap(fromMarkdown(source, defaultSchemaSpec));
    expect(toMarkdown(plain)).toBe(source);

    const withIds = toMarkdown(plain, { ids: true });
    expect(withIds).not.toContain("<!-- block:");
    for (const title of titles) expect(withIds).toMatch(new RegExp(`^${title} <!-- b:[^ ]+ -->$`, "m"));
    const again = unwrap(fromMarkdown(withIds, defaultSchemaSpec));
    expect(toMarkdown(again, { ids: true })).toBe(withIds);
  });

  test("a heading without level is written as level 1", () => {
    const d = { blocks: [{ id: "h1", type: "heading", content: [{ text: "Title" }] }] };
    expect(toMarkdown(d as never, { ids: true })).toBe("# Title <!-- b:h1 -->\n");
    expect(toHTML(d as never)).toContain("<h1");
  });
});
