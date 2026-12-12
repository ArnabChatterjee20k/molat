import { describe, expect, test } from "vitest";
import { fromHTML, isSafeUrl, toHTML, toMarkdown, validateDoc } from "../src/index.ts";
import { doc, image, link, p, t } from "./docs.ts";
import { countingIds, schema } from "./schema.ts";

describe("isSafeUrl", () => {
  test.each([
    ["https://molat.dev/a?b=1", "link", true],
    ["http://x.y", "link", true],
    ["mailto:ann@x.y", "link", true],
    ["tel:+123", "link", true],
    ["/docs", "link", true],
    ["../a b.png", "image", true],
    ["#top", "link", true],
    ["data:image/png;base64,AAAA", "image", true],
    ["data:image/png;base64,AAAA", "link", false],
    ["data:text/html,<script>", "image", false],
    ["javascript:alert(1)", "link", false],
    [" JAVA\tSCRIPT:alert(1)", "link", false],
    ["vbscript:x", "link", false],
    ["file:///etc/passwd", "image", false],
    ["ftp://x.y", "link", false],
  ] as const)("%s as %s → %s", (url, kind, expected) => {
    expect(isSafeUrl(url, kind)).toBe(expected);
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

  test("readers drop a `url` attr with an unsafe scheme", () => {
    const d = fromHTML(`<div data-type="embed" data-attrs='{"url":"javascript:x"}'></div><p>kept</p>`, schema, { createId: countingIds() });
    expect(d).toEqual({ blocks: [{ id: "n1", type: "paragraph", content: [t("kept")] }] });
  });
});
