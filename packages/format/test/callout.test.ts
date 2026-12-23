import { defaultSchema } from "@molat/engine";
import type { Block } from "@molat/engine";
import { describe, expect, test } from "vitest";
import { timeBudgetMs, timeFastest } from "../../../test-support/time-budget.ts";
import { fromHTML, fromMarkdown, toHTML, toMarkdown } from "../src/index.ts";
import { readCalloutMarker } from "../src/markdown/callout-marker.ts";
import { block, doc, p, t, ul, li, unwrap } from "./docs.ts";
import { countingIds, schema } from "./schema.ts";

const spec = defaultSchema.spec;
const read = (markdown: string, readSchema = spec) => unwrap(fromMarkdown(markdown, readSchema, { createId: countingIds() })).blocks;
/** The document as nested text: `callout:tip(paragraph"a")`. */
const outline = (blocks: readonly Block[]): string =>
  blocks.map((b) => `${b.type}${b.attrs?.tone ? `:${String(b.attrs.tone)}` : ""}${b.children ? `(${outline(b.children)})` : b.content ? JSON.stringify(b.content.map((i) => ("text" in i ? i.text : i.type)).join("")) : ""}`).join(" ");

describe("callouts in Markdown", () => {
  test("are written as GitHub's alerts", () => {
    expect(toMarkdown(doc(block("callout", [p(t("Mind the "), t("gap", { type: "bold" })), p(t("Twice."))], { tone: "warning" })))).toBe("> [!WARNING]\n> Mind the **gap**\n>\n> Twice.\n");
    expect(toMarkdown(doc(block("callout", [p(t("Plain"))])))).toBe("> [!NOTE]\n> Plain\n");
  });

  test("a first block that isn't plain words is kept apart from the marker", () => {
    expect(toMarkdown(doc(block("callout", [ul(li(p(t("one"))))], { tone: "tip" })))).toBe("> [!TIP]\n>\n> - one\n");
    expect(toMarkdown(doc(block("callout", [{ id: "r", type: "horizontal_rule" }])))).toBe("> [!NOTE]\n>\n> ---\n");
  });

  test("each kind of first block, nesting and place reads back as it was, with and without ids", () => {
    const inside: Block[][] = [
      [p()],
      [p(t("---"))],
      [p(t("[!NOTE]"))],
      [p(t("===")), p(t("x"))],
      [p(t("[!NOTE]")), p(t("[!TIP] x"))],
      [{ id: "h", type: "heading", attrs: { level: 2 }, content: [{ text: "T" }] }],
      [{ id: "c", type: "code_block", attrs: { language: "js" }, content: [{ text: "> [!NOTE]\na" }] }],
      [{ id: "i", type: "image", attrs: { src: "https://a.b/c.png" } }],
      [block("callout", [p(t("inner"))], { tone: "caution" })],
      [block("blockquote", [p(t("quoted"))])],
      [p(t("a"), { type: "hard_break" }, t("[!TIP]"))],
      [ul(li(p(t("one")), block("callout", [p(t("in an item"))], { tone: "important" })))],
    ];
    inside.forEach((children, i) => {
      for (const tone of [undefined, "important"]) {
        const written = doc(p(t("before")), block("callout", children, tone ? { tone } : undefined), block("callout", [p(t("next"))]), block("blockquote", [p(t("after"))]));
        expect(outline(read(toMarkdown(written))), `${i} plain`).toBe(outline(written.blocks));
        expect(unwrap(fromMarkdown(toMarkdown(written, { ids: true }), spec)), `${i} ids`).toEqual(written);
        expect(unwrap(fromHTML(toHTML(written), spec)), `${i} html`).toEqual(written);
      }
    });
  });

  test("a quote whose text looks like a marker stays a quote", () => {
    for (const text of ["[!NOTE]", "[!warning]", "[!TIP] "]) {
      const written = doc(block("blockquote", [p(t(text.trimEnd())), p(t("x"))]));
      expect(outline(read(toMarkdown(written)))).toBe(outline(written.blocks));
    }
  });

  test("reads any case, and only a marker alone on the first line of a quote", () => {
    expect(outline(read("> [!note]\n> a\n"))).toBe('callout:note(paragraph"a")'.replace(":note", ""));
    expect(outline(read("> [!Tip]  \n>\n> - a\n"))).toBe('callout:tip(bullet_list(list_item(paragraph"a")))');
    expect(outline(read("> [!TIP]\n"))).toBe('callout:tip(paragraph"")');
    for (const quote of ["> [!TIP] a\n", "> [!DANGER]\n> a\n", "> a\n> [!TIP]\n", "> \\[!TIP]\n> a\n", "> # b\n>\n> [!TIP]\n", "> [!NOTE\n> ]\n"]) expect(read(quote)[0]!.type, quote).toBe("blockquote");
    expect(read("[!TIP]\na\n")[0]!.type).toBe("paragraph");
    expect(outline(read("- [!TIP]\n"))).toBe('bullet_list(list_item(paragraph"[!TIP]"))');
  });

  test("a tone Markdown has no marker for is written in the fallback syntax and kept", () => {
    const written = doc(block("callout", [p(t("a"))], { tone: "danger" }));
    expect(toMarkdown(written)).toBe('<!-- block:callout {"tone":"danger"} -->\na\n\n<!-- /block:callout -->\n');
    expect(outline(read(toMarkdown(written)))).toBe('callout:danger(paragraph"a")');
  });

  test("without a callout in the schema it is a quote with its text", () => {
    const { callout: _callout, ...blocks } = schema.blocks;
    const older = { ...schema, blocks, topLevel: schema.topLevel.filter((type) => type !== "callout") };
    expect(outline(read("> [!TIP]\n> a\n", older))).toBe('blockquote(paragraph"[!TIP] a")');
  });

  test("many markers and nested callouts read within budget", () => {
    const inputs = ["> [!NOTE]\n> a\n\n".repeat(20_000), "> [!NOTE]\n".repeat(30_000), "> [!NOTE".repeat(30_000), `> [!${"N".repeat(300_000)}\n`];
    for (const markdown of inputs) {
      const options = { maxWork: Number.POSITIVE_INFINITY, maxLength: markdown.length };
      fromMarkdown(markdown, spec, options);
      const { ms, value } = timeFastest(() => fromMarkdown(markdown, spec, options));
      expect(ms, markdown.slice(0, 20)).toBeLessThan(timeBudgetMs());
      if (!value.ok) expect(value.error.code).toBe("too_deep");
    }
    const spaces = `[!NOTE]${" ".repeat(300_000)}x`;
    expect(timeFastest(() => readCalloutMarker(spaces)).ms).toBeLessThan(timeBudgetMs());
  });
});

test("a callout in HTML is a note, with its tone", () => {
  expect(toHTML(doc(block("callout", [p(t("a"))], { tone: "tip" })))).toMatch(/^<div data-block-id="[^"]+" data-type="callout" role="note" data-attrs='\{"tone":"tip"\}'><p data-block-id="[^"]+">a<\/p><\/div>$/);
});
