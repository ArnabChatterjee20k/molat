import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { fromHTML, toHTML, validateDoc } from "../src/index.ts";
import { br, doc, everything, h, li, link, mention, p, t, ul , unwrap } from "./docs.ts";
import { randomDoc, seeded } from "./random.ts";
import { countingIds, schema } from "./schema.ts";

const readHTML = (...args: Parameters<typeof fromHTML>) => unwrap(fromHTML(...args));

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
    expect(readHTML(toHTML(d), schema)).toEqual(d);
  });

  test("keeps mentions, with the space after one and markup in a name as text", () => {
    const d = doc(p(t("Ask "), mention("u1", "Ada Lovelace"), t(" ")), p(mention("u2", '<img src=x onerror="a()"> "q" \' & 你好'), t(" ok")));
    const html = toHTML(d);
    // The name is also kept in an attribute, where markup is only text.
    expect(html.replace(/data-attrs='[^']*'/g, "")).not.toContain("<img");
    expect(readHTML(html, schema)).toEqual(d);
  });

  test("keeps emoji of many code points", () => {
    const d = doc(p(t("Hi 👋🏽 "), t("❤️👩‍💻", "bold"), t(" 1️⃣🇫🇷")), h(2, t("🚀 Launch 🏴󠁧󠁢󠁳󠁣󠁴󠁿")));
    expect(readHTML(toHTML(d), schema)).toEqual(d);
  });

  test("random documents", () => {
    const random = seeded(11);
    for (let i = 0; i < propertyRuns(); i++) {
      const d = randomDoc(random);
      const html = toHTML(d);
      const back = readHTML(html, schema);
      if (JSON.stringify(back) !== JSON.stringify(d)) expect({ html, back }).toEqual({ html, back: d });
    }
  }, 120_000);
});

describe("fromHTML cleans up pasted HTML", () => {
  test.each(["word.html", "google-docs.html", "notion.html"])("%s", async (name) => {
    const d = readHTML(fixture(name), schema, { createId: countingIds() });
    expect(validateDoc(d, schema)).toEqual({ ok: true, value: d });
    await expect(`${JSON.stringify(d, null, 2)}\n`).toMatchFileSnapshot(`fixtures/paste/${name.replace(".html", ".json")}`);
  });

  test("Google Docs: the font-weight:normal wrapper does not bold the document", () => {
    const d = readHTML(fixture("google-docs.html"), schema);
    const boldRuns = d.blocks.flatMap((b) => b.content ?? []).filter((inline) => inline.marks?.some((m) => m.type === "bold"));
    expect(boldRuns).toEqual([t("bold", "bold")]);
  });

  test("Word: list paragraphs become nested bullet and numbered lists without their typed markers", () => {
    const d = readHTML(fixture("word.html"), schema, { createId: countingIds() });
    const lists = d.blocks.filter((b) => b.type.endsWith("_list"));
    expect(lists.map((b) => b.type)).toEqual(["bullet_list", "ordered_list"]);
    expect(JSON.stringify(lists[0])).toContain('"A detail of it"');
    expect(lists[0]!.children![0]!.children![1]!.type).toBe("bullet_list");
    expect(JSON.stringify(d)).not.toMatch(/·|\u00a0|"o"|1\./);
  });

  test("drops scripts, styles, comments and javascript: links", () => {
    const d = readHTML(`<style>p{}</style><!-- x --><p onclick="x()">a <a href="javascript:alert(1)">b</a> <a href=" java\tscript:x">c</a><script>alert(1)</script></p><img src="javascript:x">`, schema, { createId: countingIds() });
    expect(d).toEqual({ blocks: [{ id: "n1", type: "paragraph", content: [t("a b c")] }] });
  });

  test("drops unsafe URLs that come through data-attrs", () => {
    const d = readHTML(`<p><span data-mark="link" data-attrs='{"href":"javascript:alert(1)"}'>x</span><img src="a.png" data-attrs='{"src":"javascript:x"}'></p><div data-type="image" data-attrs='{"src":"javascript:y"}'></div>`, schema, { createId: countingIds() });
    expect(d).toEqual({ blocks: [{ id: "n1", type: "paragraph", content: [t("x")] }] });
  });

  test("background on a block (cell shading) is not a highlight; on inline text it is", () => {
    const d = readHTML(`<table><tr><td style="background:#D9D9D9"><p class=MsoNormal>shaded <span style="background:yellow">marked</span></p></td></tr></table>`, schema, { createId: countingIds() });
    const content = d.blocks[0]!.children![1]!.children![0]!.children![0]!.content;
    expect(content).toEqual([t("shaded "), t("marked", { type: "highlight", attrs: { color: "#ffff00" } })]);
  });

  test.each([
    ["background-color: rgb(255, 255, 255)", undefined],
    ["background-color: rgba(10, 20, 30, 0)", undefined],
    ["background: url(https://images.example/x.png)", undefined],
    ["background: transparent", undefined],
    ["background: WHITE", undefined],
    ["background-color: expression(alert(1))", undefined],
    ["background: url(x.png) no-repeat #FFF200 left top", "#fff200"],
    ["background-color: rgb(255, 242, 0)", "#fff200"],
    ["background-color: rgba(255 242 0 / 50%)", "#fff20080"],
    ["background-color: hsl(60, 100%, 50%)", "#ffff00"],
    ["background-color: #ff0", "#ffff00"],
    ["mso-highlight: darkYellow", "#808000"],
  ])("inline %s → highlight %s", (css, color) => {
    const content = readHTML(`<p><span style="${css}">x</span></p>`, schema).blocks[0]!.content;
    expect(content).toEqual([color ? t("x", { type: "highlight", attrs: { color } }) : t("x")]);
  });

  test("ignores ids that are not portable, such as ones starting with $", () => {
    const d = readHTML(`<p data-block-id="$x">a</p><p data-block-id="ok">b</p>`, schema, { createId: countingIds() });
    expect(d.blocks.map((b) => b.id)).toEqual(["n1", "ok"]);
  });

  test("collapses whitespace like a browser, unless the HTML came from toHTML", () => {
    expect(readHTML("<p>  a \n  b&nbsp; <br> c </p>", schema, { createId: countingIds() })).toEqual(doc({ id: "n1", type: "paragraph", content: [t("a b"), br, t("c")] }));
    const spaced = doc({ id: "p1", type: "paragraph", content: [t("  a  b ")] });
    expect(readHTML(toHTML(spaced), schema)).toEqual(spaced);
  });

  test("puts loose inline content and stray list items into blocks the schema allows", () => {
    const d = readHTML("text <b>bold</b><div>block</div><li>orphan</li><ul><p>not an item</p></ul>", schema, { createId: countingIds() });
    expect(validateDoc(d, schema).ok).toBe(true);
    expect(d.blocks.map((b) => b.type)).toEqual(["paragraph", "paragraph", "bullet_list", "bullet_list"]);
  });
});
