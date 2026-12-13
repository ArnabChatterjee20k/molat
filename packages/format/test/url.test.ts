import { describe, expect, test } from "vitest";
import { fromHTML, fromMarkdown, toHTML, toMarkdown, validateDoc } from "../src/index.ts";
import { isSafeImageUrl, isSafeLinkUrl } from "@molat/engine";
import { doc, image, link, p, t } from "./docs.ts";
import { countingIds, schema } from "./schema.ts";

describe("URL checks (the engine's)", () => {
  test.each([
    ["https://molat.dev/a?b=1", true, true],
    ["http://x.y", true, true],
    ["mailto:ann@x.y", true, false],
    ["tel:+123", true, false],
    ["/docs", true, true],
    ["#top", true, true],
    ["data:image/png;base64,AAAA", false, true],
    ["data:image/svg+xml;base64,AAAA", false, false],
    ["data:text/html,<script>", false, false],
    ["blob:https://x.y/1", false, true],
    ["javascript:alert(1)", false, false],
    [" JAVA\tSCRIPT:alert(1)", false, false],
    ["vbscript:x", false, false],
    ["file:///etc/passwd", false, false],
    ["ftp://x.y", false, false],
  ] as const)("%s: link %s, image %s", (url, link, image) => {
    expect([isSafeLinkUrl(url), isSafeImageUrl(url)]).toEqual([link, image]);
  });
});

describe("writers never output an unsafe URL", () => {
  const unsafe = doc(
    p(t("a "), t("bad", link("javascript:alert(1)")), t(" good", link("https://ok.example"))),
    image({ src: "javascript:alert(2)", alt: "x" }),
    { id: "e1", type: "embed", attrs: { url: "vbscript:x" } },
    p({ type: "mention", attrs: { id: "u", label: "M", href: "javascript:alert(3)" } }),
  );

  test("toHTML", () => {
    const html = toHTML(unsafe);
    expect(html).not.toMatch(/script:/i);
    expect(html).toContain('href="https://ok.example"');
  });

  test("toMarkdown", () => {
    for (const ids of [true, false]) {
      const markdown = toMarkdown(unsafe, { ids });
      expect(markdown).not.toMatch(/script:/i);
      expect(markdown).toContain("[ good](https://ok.example)");
    }
  });

  test("validateDoc reports them", () => {
    const result = validateDoc(unsafe, schema);
    const codes = result.ok ? [] : (result.error.details!.problems as { path: string; code: string }[]).filter((problem) => problem.code === "unsafe_url").map((problem) => problem.path);
    expect(codes).toEqual(["blocks[0].content[1].marks[0].attrs.href", "blocks[1].attrs.src", "blocks[2].attrs.url", "blocks[3].content[0].attrs.href"]);
  });

  test.each([
    ["Markdown", (text: string) => fromMarkdown(text, schema, { createId: countingIds() }), "[x](javascript&#58;alert(1)) ![i](javascript&colon;y)\n"],
    ["HTML", (text: string) => fromHTML(text, schema, { createId: countingIds() }), `<p><a href="javascript&#58;alert(1)">x</a> <img src="javascript&colon;y"></p>`],
  ])("%s readers check URLs after decoding character references", (_, read, input) => {
    const result = read(input);
    expect(JSON.stringify(result)).not.toMatch(/javascript/i);
    expect(result.ok && result.value.blocks[0]!.content?.map((inline) => ("text" in inline ? inline.text.trim() : inline))).toEqual(["x"]);
  });

  test("toMarkdown keeps character references in URLs literal", () => {
    const d = doc(p(t("x", link("/a&#58;b?c=1&amp;d=2&e"))), image({ src: "i&lt;.png", title: "t &amp; u" }));
    const markdown = toMarkdown(d, { ids: true });
    expect(markdown).not.toMatch(/(?<!\\)&(#|amp|lt)/);
    expect(fromMarkdown(markdown, schema)).toEqual({ ok: true, value: d });
  });

  test("newlines in a link href or title or an image src stay inside the attribute", () => {
    const d = doc(
      p(t("x", { type: "link", attrs: { href: "http://x/\n# head", title: "a\r\nb" } }), t(" y")),
      image({ src: "i.png\n# head", alt: "a" }),
    );
    for (const markdown of [toMarkdown(d, { ids: true })]) {
      expect(markdown).not.toMatch(/^# head/m);
      expect(fromMarkdown(markdown, schema)).toEqual({ ok: true, value: d });
    }
    expect(fromHTML(toHTML(d), schema)).toEqual({ ok: true, value: d });
  });

  test("an ftp link keeps its text and loses the link (allowlist)", () => {
    expect(fromMarkdown("[files](ftp://x.y/a)\n", schema, { createId: countingIds() })).toEqual({ ok: true, value: { blocks: [{ id: "n1", type: "paragraph", content: [t("files")] }] } });
  });

  test("readers drop a `url` attr with an unsafe scheme", () => {
    const d = fromHTML(`<div data-type="embed" data-attrs='{"url":"javascript:x"}'></div><p>kept</p>`, schema, { createId: countingIds() });
    expect(d).toEqual({ ok: true, value: { blocks: [{ id: "n1", type: "paragraph", content: [t("kept")] }] } });
  });
});
