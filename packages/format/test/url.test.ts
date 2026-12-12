import { describe, expect, test } from "vitest";
import { fromHTML, fromMarkdown, toHTML, toMarkdown, validateDoc } from "../src/index.ts";
import { isSafeImageUrl, isSafeLinkUrl } from "../src/url.ts";
import { doc, image, link, p, t } from "./docs.ts";
import { countingIds, schema } from "./schema.ts";

describe("URL checks (copy of the engine's, PR #13)", () => {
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

  test("an ftp link keeps its text and loses the link (allowlist)", () => {
    expect(fromMarkdown("[files](ftp://x.y/a)\n", schema, { createId: countingIds() })).toEqual({ ok: true, value: { blocks: [{ id: "n1", type: "paragraph", content: [t("files")] }] } });
  });

  test("readers drop a `url` attr with an unsafe scheme", () => {
    const d = fromHTML(`<div data-type="embed" data-attrs='{"url":"javascript:x"}'></div><p>kept</p>`, schema, { createId: countingIds() });
    expect(d).toEqual({ ok: true, value: { blocks: [{ id: "n1", type: "paragraph", content: [t("kept")] }] } });
  });
});
