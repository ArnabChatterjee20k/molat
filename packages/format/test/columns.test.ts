// Columns in Markdown (the fallback syntax: one column's text after the other's) and in HTML (side by side by inline style).
import { defaultSchema } from "@molat/engine";
import type { Block } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { block, code, doc, h, image, li, p, t, ul, unwrap } from "./docs.ts";

const spec = defaultSchema.spec;
const column = (...children: Block[]): Block => block("layout_column", children);
const columns = (...children: Block[]): Block => block("column_layout", children);
const equation = (tex: string): Block => ({ ...image({ tex }), type: "math_block" });
/** The document as nested text: `columns(column("a") column("b"))`. */
const outline = (blocks: readonly Block[]): string =>
  blocks.map((b) => (b.children ? `${b.type}(${outline(b.children)})` : b.content ? JSON.stringify(b.content.map((i) => ("text" in i ? i.text : i.type)).join("")) : b.type)).join(" ");

describe("columns", () => {
  test("are written so other tools show the text of one column after the other", () => {
    const markdown = toMarkdown(doc(columns(column(p(t("On the left."))), column(p(t("On the "), t("right", { type: "bold" }), t("."))))));
    expect(markdown).toBe("<!-- block:column_layout -->\n<!-- block:layout_column -->\nOn the left.\n\n<!-- /block:layout_column -->\n\n<!-- block:layout_column -->\nOn the **right**.\n\n<!-- /block:layout_column -->\n\n<!-- /block:column_layout -->\n");
    expect(outline(unwrap(fromMarkdown(markdown, { ...spec, blocks: Object.fromEntries(Object.entries(spec.blocks).filter(([type]) => type !== "column_layout" && type !== "layout_column")) as typeof spec.blocks, topLevel: spec.topLevel.filter((type) => type !== "column_layout") })).blocks)).toBe('column_layout(layout_column("On the left.") layout_column("On the right."))');
  });

  test("are divs side by side in HTML", () => {
    const html = toHTML(doc(columns(column(p(t("a"))), column(p(t("b"))))));
    const page = html.replace(/ data-block-id="[^"]*"/g, "");
    expect(page).toBe('<div data-type="column_layout" style="display:flex;flex-wrap:wrap;gap:24px"><div data-type="layout_column" style="flex:1 1 180px;min-width:0"><p>a</p></div><div data-type="layout_column" style="flex:1 1 180px;min-width:0"><p>b</p></div></div>');
  });

  test("each kind and number of columns reads back as it was", () => {
    const written = [
      [column(p()), column(p())],
      [column(p(t("a")))],
      [column(p(t("a"))), column(h(2, t("b")), code("<!-- /block:layout_column -->\n", "html")), column(ul(li(p(t("c"))))), column(image({ src: "https://a.b/c.png" })), column(p(t("<!-- block:column_layout -->")))],
      [column(p(t("a "), { type: "math", attrs: { tex: "x^2" } }), equation("\\frac{a}{b}\n+ c")), column(equation("a\n\nb"))],
      [column(block("callout", [p(t("a"))], { tone: "tip" }), p(t("b"))), column(block("blockquote", [p(t("d"))]))],
    ].map((children) => doc(p(t("before")), columns(...children), columns(column(p(t("next"))), column(p())), p(t("after"))));
    for (const one of written) {
      expect(outline(unwrap(fromMarkdown(toMarkdown(one), spec)).blocks)).toBe(outline(one.blocks));
      expect(unwrap(fromMarkdown(toMarkdown(one, { ids: true }), spec))).toEqual(one);
      expect(unwrap(fromHTML(toHTML(one), spec))).toEqual(one);
    }
  });

  test("out of place, their text stays and the columns go", () => {
    const at = (html: string) => outline(unwrap(fromHTML(html, spec)).blocks);
    const inner = '<div data-type="column_layout"><div data-type="layout_column"><p>a</p></div><div data-type="layout_column"><p>b</p></div></div>';
    expect(at(`<div data-type="column_layout"><div data-type="layout_column">${inner}</div><div data-type="layout_column"><p>c</p></div></div>`)).toBe('column_layout(layout_column("a" "b") layout_column("c"))');
    expect(at(`<ul><li>${inner}</li></ul>`)).toBe('bullet_list(list_item("a" "b"))');
    expect(at(`<table><tr><td>${inner}</td></tr></table>`)).toContain('table_cell("a" "b")');
    expect(at('<div data-type="layout_column"><p>a</p></div>')).toBe('"a"');
    expect(at('<div data-type="column_layout"><p>a</p><p>b</p></div>')).toBe('column_layout(layout_column("a") layout_column("b"))');
    expect(outline(unwrap(fromMarkdown("> <!-- block:column_layout -->\n> <!-- block:layout_column -->\n> a\n>\n> <!-- /block:layout_column -->\n>\n> <!-- /block:column_layout -->\n", spec)).blocks)).toBe('blockquote("a")');
  });

  test("attrs they don't have are kept and change nothing", () => {
    const read = unwrap(fromMarkdown('<!-- block:column_layout {"count":-1,"__proto__":{"x":1}} -->\n<!-- block:layout_column {"width":"wide"} -->\na\n\n<!-- /block:layout_column -->\n\n<!-- /block:column_layout -->\n', spec));
    expect(outline(read.blocks)).toBe('column_layout(layout_column("a"))');
    expect(unwrap(fromHTML(toHTML(read), spec))).toEqual(read);
  });

  test("many, unclosed and nested columns read within budget", () => {
    const options = { maxWork: Number.POSITIVE_INFINITY, maxLength: 4_000_000 };
    const one = "<!-- block:layout_column -->\na\n\n<!-- /block:layout_column -->\n\n";
    for (const markdown of [`<!-- block:column_layout -->\n${one.repeat(5_000)}<!-- /block:column_layout -->\n`, "<!-- block:column_layout -->\n\n".repeat(10_000), "<!-- block:layout_column -->\n\n".repeat(10_000), "<!-- block:column_layout -->\n<!-- block:layout_column -->\n\n".repeat(200) + "a"]) {
      const { ms } = timeFastest(() => fromMarkdown(markdown, spec, options));
      expect(ms, markdown.slice(0, 40)).toBeLessThan(timeBudgetMs());
    }
    for (const html of ['<div data-type="column_layout"><div data-type="layout_column">'.repeat(5_000), `<div data-type="column_layout">${'<div data-type="layout_column"><p>a</p></div>'.repeat(5_000)}</div>`]) {
      const { ms } = timeFastest(() => fromHTML(html, spec, options));
      expect(ms, html.slice(0, 40)).toBeLessThan(timeBudgetMs());
    }
  });
});
