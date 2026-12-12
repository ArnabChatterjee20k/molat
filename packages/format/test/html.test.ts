import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { fromHTML, toHTML, validateDoc } from "../src/index.ts";
import { br, doc, everything, h, li, link, mention, p, t, ul } from "./docs.ts";
import { randomDoc, seeded } from "./random.ts";
import { countingIds, schema } from "./schema.ts";

const fixture = (name: string): string => readFileSync(new URL(`fixtures/paste/${name}`, import.meta.url), "utf8");

describe("toHTML", () => {
  test("writes semantic HTML with data-block-id on every block", () => {
    const d = doc(
      h(2, t("Title")),
      p(t("a "), t("b", "bold", link("https://x.y")), br, mention("u1", "Ann <3>")),
      ul(li(p(t("item")))),
    );
    const ids = d.blocks.flatMap((b) => [b.id, ...(b.children ?? []).flatMap((c) => [c.id, ...(c.children ?? []).map((g) => g.id)])]);
    expect(toHTML(d)).toBe(
      `<h2 data-block-id="${ids[0]}">Title</h2>` +
        `<p data-block-id="${ids[1]}">a <strong><a href="https://x.y">b</a></strong><br><span data-atom="mention" data-attrs='{"id":"u1","label":"Ann <3>"}'>Ann &lt;3&gt;</span></p>` +
        `<ul data-block-id="${ids[2]}"><li data-block-id="${ids[3]}"><p data-block-id="${ids[4]}">item</p></li></ul>`,
    );
  });
});

describe("doc → HTML → doc", () => {
  test("gives back the same document, ids included", () => {
    const d = everything();
    expect(fromHTML(toHTML(d), schema)).toEqual(d);
  });

  test("200 random documents", () => {
    const random = seeded(11);
    for (let i = 0; i < 200; i++) {
      const d = randomDoc(random);
      const html = toHTML(d);
      const back = fromHTML(html, schema);
      if (JSON.stringify(back) !== JSON.stringify(d)) expect({ html, back }).toEqual({ html, back: d });
    }
  });
});

describe("fromHTML cleans up pasted HTML", () => {
  test.each(["word.html", "google-docs.html", "notion.html"])("%s", async (name) => {
    const d = fromHTML(fixture(name), schema, { createId: countingIds() });
    expect(validateDoc(d, schema)).toEqual({ ok: true, value: d });
    await expect(`${JSON.stringify(d, null, 2)}\n`).toMatchFileSnapshot(`fixtures/paste/${name.replace(".html", ".json")}`);
  });

  test("Google Docs: the font-weight:normal wrapper does not bold the document", () => {
    const d = fromHTML(fixture("google-docs.html"), schema);
    const boldRuns = d.blocks.flatMap((b) => b.content ?? []).filter((inline) => inline.marks?.some((m) => m.type === "bold"));
    expect(boldRuns).toEqual([t("bold", "bold")]);
  });

  test("Word: list paragraphs become nested bullet and numbered lists without their typed markers", () => {
    const d = fromHTML(fixture("word.html"), schema, { createId: countingIds() });
    const lists = d.blocks.filter((b) => b.type.endsWith("_list"));
    expect(lists.map((b) => b.type)).toEqual(["bullet_list", "ordered_list"]);
    expect(JSON.stringify(lists[0])).toContain('"A detail of it"');
    expect(lists[0]!.children![0]!.children![1]!.type).toBe("bullet_list");
    expect(JSON.stringify(d)).not.toMatch(/·|\u00a0|"o"|1\./);
  });

  test("drops scripts, styles, comments and javascript: links", () => {
    const d = fromHTML(`<style>p{}</style><!-- x --><p onclick="x()">a <a href="javascript:alert(1)">b</a> <a href=" java\tscript:x">c</a><script>alert(1)</script></p><img src="javascript:x">`, schema, { createId: countingIds() });
    expect(d).toEqual({ blocks: [{ id: "n1", type: "paragraph", content: [t("a b c")] }] });
  });

  test("collapses whitespace like a browser, unless the HTML came from toHTML", () => {
    expect(fromHTML("<p>  a \n  b&nbsp; <br> c </p>", schema, { createId: countingIds() })).toEqual(doc({ id: "n1", type: "paragraph", content: [t("a b"), br, t("c")] }));
    const spaced = doc({ id: "p1", type: "paragraph", content: [t("  a  b ")] });
    expect(fromHTML(toHTML(spaced), schema)).toEqual(spaced);
  });

  test("puts loose inline content and stray list items into blocks the schema allows", () => {
    const d = fromHTML("text <b>bold</b><div>block</div><li>orphan</li><ul><p>not an item</p></ul>", schema, { createId: countingIds() });
    expect(validateDoc(d, schema).ok).toBe(true);
    expect(d.blocks.map((b) => b.type)).toEqual(["paragraph", "paragraph", "bullet_list", "bullet_list"]);
  });
});
