import { defaultSchema } from "@molat/engine";
import type { Block } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { createMarkdownStreamReader, fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { block, br, code, doc, h, image, li, link, mention, p, t, ul, unwrap } from "./docs.ts";
import { countingIds, schema } from "./schema.ts";

const spec = defaultSchema.spec;
const read = (markdown: string, readSchema = spec) => unwrap(fromMarkdown(markdown, readSchema, { createId: countingIds() })).blocks;
const readHtml = (html: string, readSchema = spec) => unwrap(fromHTML(html, readSchema, { createId: countingIds() })).blocks;
const toggle = (...children: Block[]): Block => block("toggle", children);
/** The document as nested text: `toggle(paragraph"title" paragraph"body")`. */
const outline = (blocks: readonly Block[]): string =>
  blocks.map((b) => `${b.type}${b.children ? `(${outline(b.children)})` : b.content ? JSON.stringify(b.content.map((i) => ("text" in i ? i.text : i.type)).join("")) : ""}`).join(" ");

const titled = toggle(p(t("How do I "), t("undo", { type: "bold" }), t("?")), p(t("Press the "), t("keys", { type: "italic" })), ul(li(p(t("one")))));

describe("toggles in Markdown", () => {
  test("are written as details with a summary", () => {
    expect(toMarkdown(doc(titled))).toBe("<details>\n<summary>How do I <strong>undo</strong>?</summary>\n\nPress the *keys*\n\n- one\n\n</details>\n");
    expect(toMarkdown(doc(toggle(h(2, t("Part")))))).toBe("<details>\n<summary><h2>Part</h2></summary>\n\n</details>\n");
  });

  test("each kind of title and body, nesting and place reads back as it was, with and without ids", () => {
    const inside: Block[][] = [
      [p()],
      [p(), p()],
      [p(), p(t("body"))],
      [h(3, t("Heading")), p(t("body"))],
      [p(t("a < b & </summary></details> \"c\"")), p(t("</details>")), p(t("<details>"))],
      [p(t(" two  spaces "))],
      [p(t("line"), br, t("break")), p(t("x"))],
      [p(t("see "), t("this", link("https://a.b/c?d=1&e=2")), t(" "), mention("u1", "Ann"), t(" "), t("x()", "code"))],
      [p(t("On "), { type: "math", attrs: { tex: "a<b" } }, t(" and $5 or $c$")), p({ type: "math", attrs: { tex: "x^2" } }), { ...image({ tex: "a\n+ b" }), type: "math_block" }, p(t("x"))],
      [{ ...image({ tex: "a" }), type: "math_block" }, p(t("x"))],
      [code("<details>\n\n</details>", "html"), p(t("x"))],
      [p(t("t")), code("<details>\n\n</details>", "html")],
      [image({ src: "https://a.b/c.png" }), p(t("x"))],
      [ul(li(p(t("list title")))), p(t("x"))],
      [toggle(p(t("inner title")), p(t("inner"))), p(t("x"))],
      [p(t("t")), toggle(p(t("inner title")), p(t("inner"))), toggle(p(t("second"))), p(t("x"))],
      [p(t("t")), ul(li(p(t("one")), toggle(p(t("in an item")), p(t("deep")))), li(toggle(p(t("first in an item")))))],
      [p(t("t")), block("blockquote", [toggle(p(t("quoted")), p(t("q")))])],
      [p(t("t")), block("callout", [toggle(p(t("called")), p(t("q")))])],
    ];
    inside.forEach((children, i) => {
      const written = doc(p(t("before")), toggle(...children), toggle(p(t("next"))), p(t("after")));
      expect(outline(read(toMarkdown(written))), `${i} plain`).toBe(outline(written.blocks));
      expect(unwrap(fromMarkdown(toMarkdown(written, { ids: true }), spec)), `${i} ids`).toEqual(written);
      expect(unwrap(fromHTML(toHTML(written), spec)), `${i} html`).toEqual(written);
    });
  });

  test("reads the ways people write it", () => {
    const expected = 'toggle(paragraph"T" paragraph"body")';
    for (const markdown of [
      "<details>\n<summary>T</summary>\n\nbody\n\n</details>\n",
      "<details><summary>T</summary>\n\nbody\n</details>\n",
      "<details open>\n\n<summary>T</summary>\n\nbody\n\n</details>\n",
      "<details>\n<summary>T</summary>\nbody\n</details>\n",
      "<details>\n<summary>\nT\n</summary>\n\nbody\n\n</details>\n",
      "<DETAILS><SUMMARY>T</SUMMARY><p>body</p></DETAILS>\n",
    ]) {
      expect(outline(read(markdown)), markdown).toBe(expected);
    }
  });

  test("a title written as Markdown", () => {
    expect(outline(read("<details>\n<summary>\n\n## T\n\n</summary>\n\nbody\n\n</details>\n"))).toBe('toggle(heading"T" paragraph"body")');
    expect(outline(read("<details><summary>a</summary><summary>\n\nT\n\n</summary>\n\nbody\n\n</details>\n"))).toBe('toggle(paragraph"a" paragraph"T" paragraph"body")');
    expect(outline(read("<details><p>a <summary>\n\nT\n\nbody\n\n</details>\n"))).toContain('"a"');
    expect(outline(read("<details>\nlead\n<summary>\n\nT\n\n</summary>\n\nbody\n\n</details>\n"))).toBe('toggle(paragraph"T" paragraph"lead" paragraph"body")');
  });

  test("a tag in an attribute or a script is not one", () => {
    for (const html of ['<p title="<details>">x</p>', "<p title = '</p><details>'>x</p>", "<script>'<details>'</script><p>x</p>"]) {
      expect(outline(read(`${html}\n\nmid\n\n</details>\n`)), html).toBe('paragraph"x" paragraph"mid"');
    }
  });

  test("toggles right after one another, with no blank line between them", () => {
    for (const after of ["\n<!-- next -->\n<p>words</p>", " <!-- end --> words", "\n<!-- a --><!-- b -->\nwords"]) {
      expect(outline(read(`<details>\n<summary>A</summary>\n\na\n\n</details>${after}\n`)), after).toBe('toggle(paragraph"A" paragraph"a") paragraph"words"');
    }
    const markdown = "<details>\n<summary>A</summary>\n\na\n\n</details>\n<details>\n<summary>B</summary>\n\nb\n\n</details>\n";
    expect(outline(read(markdown))).toBe('toggle(paragraph"A" paragraph"a") toggle(paragraph"B" paragraph"b")');
  });

  test("one that is never closed takes only what its HTML holds, and a stray closing tag nothing", () => {
    expect(outline(read("<details>\n<summary>A</summary>\n\nafter\n"))).toBe('toggle(paragraph"A") paragraph"after"');
    expect(outline(read("before\n\n</details>\n\nafter\n"))).toBe('paragraph"before" paragraph"after"');
    expect(outline(read("<details>\n\n</details>\n\nafter\n"))).toBe('paragraph"after"');
  });

  test("without a toggle in the schema its text stays", () => {
    const { toggle: _toggle, ...blocks } = schema.blocks;
    const older = { ...schema, blocks, topLevel: schema.topLevel.filter((type) => type !== "toggle") };
    expect(outline(read(toMarkdown(doc(titled)), older))).toBe('paragraph"How do I undo?" paragraph"Press the keys" bullet_list(list_item(paragraph"one"))');
  });

  test.each(["<!-->", "<!--->", "<!-- a -->"])("text after %s right behind it stays", (comment) => {
    const plain = outline(read("<details>\n<summary>T</summary>\n\nbody\n\n</details>\n\nw5"));
    const read5 = outline(read(`<details>\n<summary>T</summary>\n\nbody\n\n</details>${comment} w5`));
    expect(read5).toContain("w5");
    expect(read5.startsWith(plain.slice(0, plain.indexOf(" paragraph\"w5")))).toBe(true);
  });

  test("a stream gives it once it is closed", () => {
    const reader = createMarkdownStreamReader(spec);
    const push = (text: string): string => {
      const read = reader.push(text);
      return read.ok ? outline(read.value) : read.error.code;
    };
    expect(push("<details>\n<summary>T</summary>\n\nbody\n\nmore\n\n")).toBe("");
    expect(push("</details>\n\nafter\n\n")).toBe('toggle(paragraph"T" paragraph"body" paragraph"more") paragraph"after"');
  });

  test("many tags, open or stray, read within budget", () => {
    const inputs = [
      "<details>\n<summary>a</summary>\n\nb\n\n</details>\n\n".repeat(8_000),
      "<details>\n\n".repeat(25_000),
      `<div>${"<details a='".repeat(25_000)}`,
      `<div>${"<script><details>".repeat(20_000)}`,
      `<details>\n${"<summary ".repeat(30_000)}`,
      "</details>\n\n".repeat(25_000),
      "<details>".repeat(30_000),
      "</details>".repeat(30_000),
      "<details ".repeat(30_000),
      `<details>${"<!--".repeat(60_000)}`,
      `<details>${"<summary>".repeat(20_000)}`,
    ];
    for (const markdown of inputs) {
      const options = { maxWork: Number.POSITIVE_INFINITY, maxLength: markdown.length };
      fromMarkdown(markdown, spec, options);
      const { ms, value } = timeFastest(() => fromMarkdown(markdown, spec, options));
      expect(ms, markdown.slice(0, 20)).toBeLessThan(timeBudgetMs());
      if (!value.ok) expect(["too_deep", "too_large"], markdown.slice(0, 20)).toContain(value.error.code);
    }
  });
});

describe("toggles in HTML", () => {
  test("are written as details, closed", () => {
    expect(toHTML(doc(titled)).replace(/ data-block-id="[^"]+"/g, "")).toBe("<details><summary>How do I <strong>undo</strong>?</summary><p>Press the <em>keys</em></p><ul><li><p>one</p></li></ul></details>");
  });

  test("reads other pages' details", () => {
    expect(outline(readHtml("<details open><summary><span>T</span></summary>loose <b>text</b><p>p</p></details>"))).toBe('toggle(paragraph"T" paragraph"loose text" paragraph"p")');
    expect(outline(readHtml("<details><p>a</p><summary><h3>T</h3></summary></details>"))).toBe('toggle(heading"T" paragraph"a")');
    expect(outline(readHtml("<details><p>a</p><p>b</p></details>"))).toBe('toggle(paragraph"a" paragraph"b")');
    expect(outline(readHtml("<details></details><p>b</p>"))).toBe('paragraph"b"');
  });
});
