import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { defineBlock, defaultSchema, validateDoc, type Block, type Doc, type Inline } from "@molat/engine";
import { propertyRuns } from "../../../test-support/property-runs.ts";
import { plainDoc, suggestedEdits } from "../../../test-support/suggested-edits.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { hiddenMarker, randomDocWithUnknown, seeded } from "../../../test-support/unknown-content.ts";
import { exportEpub, type EpubExportOptions } from "../src/index.ts";
import { parseXml, textOf, type XmlElement } from "../src/xml.ts";
import { bold, code, doc, h, hr, image, italic, li, link, ol, p, pngBytes, pngDataUrl, prettyXml, quote, task, tasks, text, ul } from "./kit.ts";
import { sampleDoc } from "./sample.ts";

const modified = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));

interface Book {
  readonly files: Record<string, Uint8Array>;
  page(name: string): string;
}

/** The files of an exported book, checked by the rules that hold for every one (see assertBookRules). */
async function book(input: Doc, options: EpubExportOptions = {}): Promise<Book> {
  const file = await exportEpub(input, { modified, ...options });
  const files = unzipSync(file);
  assertBookRules(file, files);
  return { files, page: (name) => strFromU8(files[`EPUB/${name}`]!) };
}

function elementsOf(root: XmlElement): XmlElement[] {
  const found: XmlElement[] = [];
  const open = [root];
  while (open.length > 0) {
    const element = open.pop()!;
    found.push(element);
    for (let i = element.children.length - 1; i >= 0; i--) {
      const child = element.children[i]!;
      if (typeof child !== "string") open.push(child);
    }
  }
  return found;
}

/** The EPUB 3.3 rules a writer can break: package layout, manifest and spine, unique ids, and links that resolve. */
function assertBookRules(file: Uint8Array, files: Record<string, Uint8Array>): void {
  // The first entry: "mimetype", stored, no extra field, so its content starts at byte 38.
  expect(strFromU8(file.subarray(0, 58), true).slice(30)).toBe("mimetypeapplication/epub+zip");
  expect(file[8]! | (file[9]! << 8)).toBe(0);
  const container = parseXml(strFromU8(files["META-INF/container.xml"]!));
  const rootfile = elementsOf(container).find(({ name }) => name === "rootfile")!;
  const opf = elementsOf(parseXml(strFromU8(files[rootfile.attrs["full-path"]!]!)));
  const items = opf.filter(({ name }) => name === "item");
  const listed = items.map(({ attrs }) => `EPUB/${attrs.href}`);
  expect([...listed].sort()).toEqual(Object.keys(files).filter((name) => name.startsWith("EPUB/") && name !== "EPUB/package.opf").sort());
  const itemIds = new Set(items.map(({ attrs }) => attrs.id));
  expect(itemIds.size).toBe(items.length);
  expect(items.filter(({ attrs }) => attrs.properties === "nav")).toHaveLength(1);
  const spine = opf.filter(({ name }) => name === "itemref");
  expect(spine.length).toBeGreaterThan(0);
  for (const { attrs } of spine) expect(itemIds.has(attrs.idref)).toBe(true);

  const pages = new Map(items.filter(({ attrs }) => attrs["media-type"] === "application/xhtml+xml").map(({ attrs }) => [attrs.href!, elementsOf(parseXml(strFromU8(files[`EPUB/${attrs.href}`]!)))]));
  const ids = new Map([...pages].map(([name, elements]) => [name, elements.flatMap(({ attrs }) => (attrs.id === undefined ? [] : [attrs.id]))]));
  for (const [name, elements] of pages) {
    expect(new Set(ids.get(name)).size, `${name}: an id is used twice`).toBe(ids.get(name)!.length);
    for (const { attrs } of elements) {
      if (attrs.src !== undefined) expect(files[`EPUB/${attrs.src}`], attrs.src).toBeDefined();
      if (attrs.href === undefined || /^(https?|mailto|tel):/.test(attrs.href)) continue;
      const [target, fragment] = attrs.href.split("#") as [string, string | undefined];
      expect(files[`EPUB/${target}`], attrs.href).toBeDefined();
      if (fragment !== undefined) expect(ids.get(target), attrs.href).toContain(fragment);
    }
  }
}

const body = (page: string): string => /<body>(.*)<\/body>/s.exec(page)![1]!;
const cell = (content: string, attrs: Record<string, unknown> = {}): Block => ({ id: `c-${content}`, type: "table_cell", attrs: attrs as never, children: [p(text(content))] });

describe("exportEpub", () => {
  it("writes a video, a sound and a file as a line with a link, or only words when it can't be followed", async () => {
    const { files } = await book(doc(
      { id: "a", type: "audio_player", attrs: { src: "https://a.b/talk.mp3", name: "The <talk>", caption: "Part 1" } },
      { id: "f", type: "file_download", attrs: { src: "local.pdf", size: 2000 } },
    ));
    const page = Object.entries(files).filter(([name]) => name.endsWith(".xhtml")).map(([, bytes]) => strFromU8(bytes)).join("");
    expect(page).toContain('<p><a href="https://a.b/talk.mp3">Audio: The &lt;talk&gt;</a></p><p>Part 1</p>');
    expect(page).toContain("<p>File: local.pdf · 2 KB</p>");
  });

  it("writes the package document and table of contents of the sample document", async () => {
    const { page } = await book(sampleDoc, { author: "Ana & Ben", identifier: "urn:example:report" });
    await expect(prettyXml(page("package.opf"))).toMatchFileSnapshot("./golden/epub/package.opf");
    await expect(prettyXml(page("nav.xhtml"))).toMatchFileSnapshot("./golden/epub/nav.xhtml");
    await expect(prettyXml(page("chapter-1.xhtml"))).toMatchFileSnapshot("./golden/epub/chapter-1.xhtml");
  });

  it("gives the same bytes for the same document and date", async () => {
    expect(await exportEpub(sampleDoc, { modified })).toEqual(await exportEpub(sampleDoc, { modified }));
  });

  it("starts a chapter at each heading 1, keeps what comes before the first, and lists headings to level 3", async () => {
    const { page, files } = await book(
      doc(p(text("Before")), h(1, text("One")), h(3, text("Deep")), h(2, text("Less deep")), h(4, text("Not listed")), h(1), h(1, text("Two  "), text("words", bold)), p(text("End"))),
    );
    expect(Object.keys(files).filter((name) => name.includes("chapter"))).toHaveLength(4);
    expect(textOf(parseXml(page("chapter-1.xhtml")))).toContain("Before");
    const labels = [...page("nav.xhtml").matchAll(/<a [^>]*>([^<]*)<\/a>/g)].map(([, label]) => label);
    expect(labels).toEqual(["One", "Deep", "Less deep", "Two words"]);
    expect(page("package.opf")).toContain("<dc:title>One</dc:title>");
  });

  it("splits at the heading level asked for", async () => {
    const input = doc(h(1, text("Book")), h(2, text("A")), h(3, text("a")), h(2, text("B")));
    const count = async (headingLevel: number) => Object.keys((await book(input, { headingLevel })).files).filter((name) => name.includes("chapter")).length;
    expect([await count(1), await count(2), await count(3), await count(9)]).toEqual([1, 3, 4, 1]);
  });

  it("takes title, author, language and identifier, and falls back when they are blank or not well formed", async () => {
    const opf = async (options: EpubExportOptions) => (await book(doc(p(text("x"))), options)).page("package.opf");
    const given = await opf({ title: " A <b> ", author: "Me", language: "pt-br", identifier: "https://example.com/1" });
    expect(given).toContain("<dc:title>A &lt;b&gt;</dc:title><dc:language>pt-BR</dc:language><dc:creator>Me</dc:creator>");
    expect(given).toContain(">https://example.com/1</dc:identifier>");
    expect(given).toContain(">2026-01-02T03:04:05Z</meta>");
    const blank = await opf({ title: "\u0001 ", author: " ", language: "not a tag", identifier: "", modified: new Date(NaN) });
    expect(blank).toContain("<dc:title>Untitled</dc:title><dc:language>en</dc:language><meta");
    expect(blank).toMatch(/>urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}<\/dc:identifier>/);
  });

  it("makes a different identifier for a changed document", async () => {
    const id = async (input: Doc) => /urn:uuid:[^<]+/.exec((await book(input)).page("package.opf"))![0];
    expect(await id(doc(p(text("a"))))).toBe(await id(doc(p(text("a")))));
    expect(await id(doc(p(text("a"))))).not.toBe(await id(doc(p(text("b")))));
  });

  it("writes a book for an empty document", async () => {
    const { page } = await book(doc());
    expect(body(page("chapter-1.xhtml"))).toBe("<p><br/></p>");
    expect(page("nav.xhtml")).toContain('<a href="chapter-1.xhtml">Untitled</a>');
  });

  it("points a link to a block at its place in the book, in any chapter, and keeps the text of links that go nowhere", async () => {
    const target: Block = { id: "the target/1", type: "paragraph", content: [{ text: "Here" }] };
    const { page } = await book(
      doc(
        p(
          text("block", link("#the%20target/1")),
          text(" missing", link("#nope")),
          text(" relative", link("/docs/page")),
          text(" script", link("javascript:alert(1)")),
          text(" broken", link("http://exa mple.com")),
          text(" web", link("https://example.com/a b|c[1]?q=\u00e9&r=5%#x#y")),
          text(" mail", link("mailto:a@example.com")),
          text(" phone", link("tel:+1 2")),
        ),
        h(1, text("Two")),
        quote(target),
      ),
    );
    expect(body(page("chapter-1.xhtml"))).toBe(
      '<p><a href="chapter-2.xhtml#block-2">block</a> missing relative script broken<a href="https://example.com/a%20b%7Cc%5B1%5D?q=%C3%A9&amp;r=5%25#x%23y"> web</a><a href="mailto:a@example.com"> mail</a><a href="tel:+1%202"> phone</a></p>',
    );
    expect(body(page("chapter-2.xhtml"))).toContain('<p id="block-2">Here</p>');
  });

  it("keeps the text of a link whose block is not written", async () => {
    const orphan: Block = { id: "row", type: "table_row", children: [cell("shown"), { ...cell("hidden", { column: "gone" }), id: "hidden" }] };
    const { page } = await book(doc(p(text("to cell", link("#hidden")), text(" to image", link("#pic"))), { id: "t", type: "table", children: [orphan] }, { id: "pic", type: "image", attrs: { src: "" } }));
    expect(body(page("chapter-1.xhtml"))).toContain("<p>to cell to image</p>");
  });

  it("points links at blocks of every kind", async () => {
    const targets: Block[] = [
      h(1, text("h")), image(pngDataUrl, null, 1, 1), image("https://example.com/x.png", null, 1, 1), hr(), quote(p()), ul(li(p())), ol(li(p())), tasks(task(true, p())), { id: "code", type: "code_block", content: [] },
      { id: "table", type: "table", children: [{ id: "cap", type: "table_caption", content: [] }, { id: "row", type: "table_row", children: [cell("x")] }] },
      { id: "chart", type: "chart", attrs: { csv: "a,b\nx,1", spec: { version: 1, type: "bar", x: "a", y: ["b"] } } },
      { id: "other", type: "callout", children: [p()] },
    ];
    const linked = targets.flatMap((block) => [block, ...(block.children ?? [])]);
    const { page } = await book(doc(p(...linked.map((block) => text(block.id, link(`#${block.id}`)))), ...targets));
    const pages = page("chapter-1.xhtml") + page("chapter-2.xhtml");
    expect(pages.match(/<a href="chapter-2\.xhtml#block-\d+">/g)).toHaveLength(linked.length);
  });

  it("writes math as MathML, says so in the manifest, and writes TeX it can't draw as code", async () => {
    const math = (tex: string): Inline => ({ type: "math", attrs: { tex } });
    const { files, page } = await book(doc(h(1, text("On "), math("\\pi")), p(text("so "), math("x^2"), math("\\foo & \u0001")), { id: "m", type: "math_block", attrs: { tex: "a < b" } }, h(1, text("Plain & <math ")), p(text("x"))));
    const first = body(page("chapter-1.xhtml"));
    expect(first).toContain('<math xmlns="http://www.w3.org/1998/Math/MathML"><semantics><msup><mi>x</mi><mn>2</mn></msup><annotation encoding="application/x-tex">x^2</annotation></semantics></math><code>\\foo &amp; ');
    expect(first).toMatch(/<div><math [^>]*display="block"/);
    const opf = strFromU8(files["EPUB/package.opf"]!);
    expect(opf).toMatch(/href="chapter-1.xhtml"[^>]* properties="mathml"/);
    expect(opf).not.toMatch(/href="chapter-2.xhtml"[^>]* properties/);
    expect(page("nav.xhtml")).toContain("On \\pi");
  });

  it("writes the text of one column after the other, for a page as narrow as a phone", async () => {
    const columns: Block = { id: "l", type: "column_layout", children: [{ id: "c1", type: "layout_column", children: [p(text("left")), ul(li(p(text("listed"))))] }, { id: "c2", type: "layout_column", children: [p(text("right"))] }] };
    const { page } = await book(doc(p(text("go", link("#c2"))), columns, p(text("after"))));
    expect(body(page("chapter-1.xhtml"))).toMatch(/<p>left<\/p><ul><li>(<p>)?listed(<\/p>)?<\/li><\/ul><div id="block-1"><p>right<\/p><\/div><p>after<\/p>/);
  });

  it("uses an id once when two blocks share it", async () => {
    const twin = (): Block => ({ id: "twin", type: "paragraph", content: [{ text: "x" }] });
    const { page } = await book(doc(p(text("go", link("#twin"))), twin(), h(1, text("Next")), twin()));
    expect(body(page("chapter-1.xhtml"))).toContain('<p id="block-1">x</p>');
    expect(body(page("chapter-2.xhtml"))).toContain("<p>x</p>");
  });

  it("embeds the images it can and links or describes the rest", async () => {
    const svg = (inner: string) => ({ bytes: new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${inner}</svg>`), mime: "image/svg+xml" });
    const loaded: Record<string, { bytes: Uint8Array; mime: string }> = {
      "https://example.com/wrong-type": { bytes: pngBytes, mime: "image/jpeg" },
      "https://example.com/photo.tiff": { bytes: new Uint8Array([0x49, 0x49, 42, 0]), mime: "image/tiff" },
      "https://example.com/ok.svg": svg('<defs><path id="a"/></defs><use xlink:href="#a" fill="url(#a)"/>'),
      "https://example.com/script.svg": svg("<script>1</script>"),
      "https://example.com/handler.svg": svg('<g onload="x()"/>'),
      "https://example.com/remote.svg": svg('<image xlink:href="https://example.com/x.png"/>'),
      "https://example.com/style.svg": svg("<style>@import 'x.css';</style>"),
      "https://example.com/broken.svg": svg("<g>"),
    };
    const { page, files } = await book(
      doc(
        image(pngDataUrl, "Data", 10.4, 20),
        ...Object.keys(loaded).map((src) => image(src, `alt of ${src.slice(20)}`, 1, 1)),
        image("https://example.com/fails.png", null, 1, 1),
        image("/relative.png", "Just alt", 1, 1),
        image("/relative.png", null, 1, 1),
        image("javascript:x", "Never linked", 1, 1),
        image("//host/share.png", "Never linked either", 1, 1),
      ),
      {
        loadImage: (src) => {
          if (src === "https://example.com/fails.png") throw new Error("offline");
          return src === pngDataUrl ? { bytes: pngBytes, mime: "image/png" } : (loaded[src] ?? null);
        },
      },
    );
    expect(Object.keys(files).filter((name) => name.includes("image"))).toEqual(["EPUB/image-1.png", "EPUB/image-2.png", "EPUB/image-3.svg"]);
    const xhtml = body(page("chapter-1.xhtml"));
    expect(xhtml).toContain('<img src="image-1.png" alt="Data" width="10" height="20"/>');
    for (const name of ["photo.tiff", "script.svg", "handler.svg", "remote.svg", "style.svg", "broken.svg"]) expect(xhtml).toContain(`<p><a href="https://example.com/${name}">alt of ${name}</a></p>`);
    expect(xhtml).toContain('<a href="https://example.com/fails.png">Image</a></p><p>Just alt</p><p>Image</p><p>Never linked</p><p>Never linked either</p>');
  });

  it("writes lists, tasks and code", async () => {
    const input = doc(
      { ...ol(li(p(text("five")), ul(li(p(text("inner")))))), attrs: { start: 5 } },
      tasks(task(true, p(text("done"))), task(false, quote(p(text("open"))))),
      { id: "code", type: "code_block", attrs: { language: "c++" }, content: [{ text: "\na < b\n\tc" }] },
      hr(),
    );
    expect(body((await book(input)).page("chapter-1.xhtml"))).toBe(
      '<ol start="5"><li><p>five</p><ul><li><p>inner</p></li></ul></li></ol>' +
        '<ul class="tasks"><li><p><span role="img" aria-label="Done">☑</span> done</p></li><li><p><span role="img" aria-label="To do">☐</span> </p><blockquote><p>open</p></blockquote></li></ul>' +
        '<pre><code class="language-c++">\na &lt; b\n\tc</code></pre><hr/>',
    );
  });

  it("writes tables with their caption, header cells, spans, alignment and gaps", async () => {
    const column = (id: string, attrs: Record<string, unknown>): Block => ({ id, type: "table_column", attrs: attrs as never });
    const table: Block = {
      id: "t",
      type: "table",
      children: [
        { id: "cap", type: "table_caption", content: [{ text: "Caption" }] },
        column("a", { width: 100, header: true }),
        column("b", { width: 300, align: "right" }),
        { id: "r1", type: "table_row", attrs: { header: true }, children: [cell("top", { column: "a", colspan: 2 })] },
        { id: "r2", type: "table_row", children: [cell("side", { column: "a", rowspan: 2 }), cell("1", { column: "b" })] },
        { id: "r3", type: "table_row", children: [] },
      ],
    };
    expect(body((await book(doc(table))).page("chapter-1.xhtml"))).toBe(
      '<table><caption>Caption</caption><colgroup><col style="width: 25%"/><col style="width: 75%"/></colgroup>' +
        '<thead><tr><th colspan="2" scope="colgroup"><p>top</p></th></tr></thead>' +
        '<tbody><tr><th rowspan="2" scope="rowgroup"><p>side</p></th><td style="text-align: right"><p>1</p></td></tr><tr><td></td></tr></tbody></table>',
    );
    // A header cell that reaches past the header rows: no <thead>, which would cut it off.
    const reaching: Block = { ...table, children: [{ id: "r1", type: "table_row", attrs: { header: true }, children: [cell("tall", { rowspan: 2 }), cell("x")] }, { id: "r2", type: "table_row", children: [cell("y")] }] };
    expect(body((await book(doc(reaching))).page("chapter-1.xhtml"))).not.toContain("<thead>");
  });

  it("writes a chart as a picture and its data as a table, and one it can't draw as its title", async () => {
    const chart = (csv: string): Block => ({ id: `chart${csv.length}`, type: "chart", attrs: { csv, spec: { version: 1, type: "bar", title: "Sales", x: "month", y: ["total"] } } });
    const { page, files } = await book(doc(chart("month,total\nJan,1\nFeb,2"), chart("")));
    const xhtml = body(page("chapter-1.xhtml"));
    expect(xhtml).toMatch(/^<figure><img src="image-1\.svg" alt="[^"]*Sales[^"]*" width="\d+" height="\d+"\/><\/figure><table><caption>Sales<\/caption>/);
    expect(xhtml).toContain("<td><p>Feb</p></td>");
    expect(xhtml).toMatch(/<\/table><p>Sales<\/p>$/);
    expect(strFromU8(files["EPUB/image-1.svg"]!)).toMatch(/^<svg/);
  });

  it("writes custom blocks through toInlines, and highlight colors only when they are colors", async () => {
    const card = defineBlock({ type: "card", spec: { kind: "atom", attrs: { url: { validate: (value) => typeof value === "string" } } }, toInlines: (block) => [{ text: String(block.attrs?.url), marks: [link(String(block.attrs?.url))] }] });
    const mark = (color: string | null) => text("m", { type: "highlight", attrs: { color } });
    const input = doc({ id: "x", type: "card", attrs: { url: "https://example.com/" } }, p(mark("#FC0"), mark("darkYellow"), mark("red;x:y"), mark(null)), p(text("both", italic, bold), text("c", code)));
    expect(body((await book(input, { blocks: [card] })).page("chapter-1.xhtml"))).toBe(
      '<p><a href="https://example.com/">https://example.com/</a></p>' +
        '<p><mark style="background-color: #fc0">m</mark><mark style="background-color: #808000">m</mark><mark>m</mark><mark>m</mark></p>' +
        "<p><strong><em>both</em></strong><code>c</code></p>",
    );
  });

  describe.each(suggestedEdits)("%s", (_name, suggested, direct) => {
    it("is left out by default and made with \"accepted\"", async () => {
      const page = async (input: Doc, options?: EpubExportOptions) => (await book(input, options)).page("chapter-1.xhtml");
      expect(await page(suggested)).toBe(await page(plainDoc));
      expect(await page(suggested, { suggestions: "accepted" })).toBe(await page(direct));
    });
  });

  it("writes a valid book for any document, with the text of unknown content and without unknown attrs or extra", async () => {
    for (let seed = 0; seed < propertyRuns(); seed++) {
      const { doc: input, shown } = randomDocWithUnknown(seeded(seed));
      expect(validateDoc(input, defaultSchema), `seed ${seed}`).toEqual({ ok: true });
      const { files } = await book(input);
      const pages = Object.entries(files).filter(([name]) => /chapter-\d+\.xhtml$/.test(name)).map(([, bytes]) => strFromU8(bytes));
      const written = pages.map((page) => textOf(parseXml(page))).join(" ");
      expect(shown.filter((marker) => !written.includes(marker)), `seed ${seed}: text left out`).toEqual([]);
      expect(pages.join("").includes(hiddenMarker), `seed ${seed}: an unknown attr or extra field was written`).toBe(false);
    }
  });

  it("writes a document nested past the engine's limit as flat paragraphs", async () => {
    let deep: Block = p(text("deepest"));
    for (let i = 0; i < 20_000; i++) deep = { id: `q${i}`, type: "blockquote", children: [deep] };
    expect(textOf(parseXml((await book({ blocks: [deep] })).page("chapter-1.xhtml")))).toContain("deepest");
  });

  it.each<[string, Doc]>([
    ["20,000 links to 20,000 blocks", { blocks: Array.from({ length: 20_000 }, (_, i) => ({ id: `b${i}`, type: "paragraph", content: [{ text: "x", marks: [link(`#b${19_999 - i}`)] }] })) }],
    ["2,000 chapters", { blocks: Array.from({ length: 2_000 }, (_, i) => ({ id: `b${i}`, type: "heading", attrs: { level: (i % 3) + 1 }, content: [{ text: `h${i}` }] })) }],
    ["one paragraph of 500 KB of line breaks and markup characters", doc(p(text("\n<&\"".repeat(125_000))))],
    ["a link of 300 KB", doc(p(text("x", link(`https://example.com/${"|".repeat(300_000)}`))))],
  ])("exports %s in linear time", async (_name, input) => {
    const options = { modified, headingLevel: 3 };
    await exportEpub(input, options);
    const { ms } = await timeFastestAsync(() => exportEpub(input, options));
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it.each([
    ["unfinished addresses", `<style>${"url(  ".repeat(50_000)}</style><g fill="${"url( ".repeat(50_000)}"/>`],
    ["CSS comments that never end", `<style>a{}${"/*".repeat(150_000)}</style><script/>`],
    ["comments that never end", `${"<!-- &a; -->".repeat(20_000)}${"<!--".repeat(60_000)}`],
    ["CDATA that never ends", `<text>${"<![CDATA[".repeat(30_000)}`],
    ["bare ampersands", `<text>${"&a".repeat(150_000)}</text><script/>`],
    ["many attributes with CSS", `${'<g style="a:/**/b"/>'.repeat(15_000)}<script/>`],
  ])("checks an SVG with %s in linear time", async (_name, inner) => {
    const bytes = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg">${inner}</svg>`);
    const run = () => exportEpub(doc(image("https://example.com/a.svg", null, 1, 1)), { modified, loadImage: () => ({ bytes, mime: "image/svg+xml" }) });
    await run();
    const { ms, value } = await timeFastestAsync(run);
    expect(ms).toBeLessThan(timeBudgetMs());
    expect(Object.keys(unzipSync(value)).some((name) => name.endsWith(".svg"))).toBe(false);
  });
});
