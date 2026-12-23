import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { defaultSchema, MAX_BLOCK_DEPTH, tableGrid, validateDoc, type Block, type Doc } from "@molat/engine";
import { importOdt } from "../src/index.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { bold, buildOdt, codeBlock, doc, expandingDeflateBlock, h, hardBreak, hr, li, ol, p, pngBytes, pngDataUrl, quote, sharedEntries, sup, task, tasks, text, ul, underline, withoutIds, zipWithDeflatedEntry, type OdtFixtureParts } from "./kit.ts";

/** Styles and list styles named the way LibreOffice names them. */
const officeStyles = `
  <style:style style:name="Standard" style:family="paragraph"/>
  <style:style style:name="Title" style:family="paragraph" style:parent-style-name="Heading"/>
  <style:style style:name="Quotations" style:family="paragraph" style:parent-style-name="Standard"/>
  <style:style style:name="Preformatted_20_Text" style:display-name="Preformatted Text" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties style:font-name="Liberation Mono"/></style:style>
  <style:style style:name="Table_20_Heading" style:display-name="Table Heading" style:family="paragraph"><style:text-properties fo:font-weight="bold"/></style:style>
  <style:style style:name="Strong_20_Emphasis" style:display-name="Strong Emphasis" style:family="text"><style:text-properties fo:font-weight="bold"/></style:style>
  <style:style style:name="Internet_20_link" style:display-name="Internet link" style:family="text"><style:text-properties fo:color="#000080" style:text-underline-style="solid"/></style:style>
  <text:list-style style:name="Bullets"><text:list-level-style-bullet text:level="1" text:bullet-char="•"/><text:list-level-style-bullet text:level="2" text:bullet-char="◦"/></text:list-style>
  <text:list-style style:name="Numbers"><text:list-level-style-number text:level="1" style:num-format="1"/><text:list-level-style-number text:level="2" style:num-format="a"/></text:list-style>`;
const read = (parts: OdtFixtureParts) => importOdt(buildOdt({ styles: officeStyles, ...parts }));
const readBody = async (body: string, more: Partial<OdtFixtureParts> = {}) => withoutIds(await read({ body, ...more }));
const blocks = (...expected: Block[]) => withoutIds(doc(...expected));
const item = (inner: string) => `<text:list-item>${inner}</text:list-item>`;
const para = (value: string, style = "Standard") => `<text:p text:style-name="${style}">${value}</text:p>`;

function heightOf(blocks: readonly Block[]): number {
  let height = 0;
  for (let level = blocks; level.length > 0; level = level.flatMap(({ children }) => children ?? [])) height++;
  return height;
}

function expectValid(imported: Doc): void {
  expect(validateDoc(imported, defaultSchema)).toEqual({ ok: true });
  expect(heightOf(imported.blocks)).toBeLessThanOrEqual(MAX_BLOCK_DEPTH);
  for (const block of imported.blocks) {
    if (block.type === "table") {
      const grid = tableGrid(block);
      expect(grid.ok && grid.value.rows.every((_, row) => Array.from({ length: grid.value.columnCount }, (__, column) => grid.value.cellAt(row, column)).every(Boolean))).toBe(true);
    }
  }
}

describe("ODT import: text", () => {
  it("reads headings, a title and paragraphs, and leaves the look of named styles out", async () => {
    expect(await readBody(`${para("The title", "Title")}<text:h text:outline-level="2">Part</text:h><text:h text:outline-level="9">Deep</text:h>${para("Body")}${para("Head", "Table_20_Heading")}`)).toEqual(
      blocks(h(1, text("The title")), h(2, text("Part")), h(6, text("Deep")), p(text("Body")), p(text("Head"))),
    );
  });

  it("reads formatting by hand and from character styles, one inside another", async () => {
    const automaticStyles = `
      <style:style style:name="P1" style:family="paragraph" style:parent-style-name="Standard"><style:text-properties fo:font-weight="bold"/></style:style>
      <style:style style:name="T1" style:family="text"><style:text-properties fo:font-weight="normal" style:text-underline-style="solid"/></style:style>
      <style:style style:name="T2" style:family="text"><style:text-properties style:text-position="33% 58%"/></style:style>
      <style:style style:name="T3" style:family="text"><style:text-properties style:font-name="Mono1"/></style:style>
      <style:style style:name="T4" style:family="text"><style:text-properties fo:background-color="transparent" style:text-line-through-style="none"/></style:style>`;
    expect(
      await readBody(`${para('all <text:span text:style-name="T1">not</text:span>', "P1")}${para('<text:span text:style-name="Strong_20_Emphasis">s<text:span text:style-name="T2">2</text:span></text:span><text:span text:style-name="T3">m</text:span><text:span text:style-name="T4">n</text:span>')}`, {
        automaticStyles,
        fonts: `<style:font-face style:name="Mono1" svg:font-family="'Courier New'"/>`,
      }),
    ).toEqual(blocks(p(text("all ", bold), text("not", underline)), p(text("s", bold), text("2", bold, sup), text("m", { type: "code" }), text("n"))));
  });

  it("joins white space the way ODF says, and keeps the spaces it counts", async () => {
    expect(await readBody(`<text:p>\n  one\n  <text:span>two </text:span> three<text:s text:c="3"/>four<text:tab/>five<text:line-break/>six</text:p>`)).toEqual(blocks(p(text("one two three   four\tfive"), hardBreak, text("six"))));
  });

  it("reads tracked changes as accepted, and leaves comments, scripts and declarations out", async () => {
    const body = `<text:tracked-changes><text:changed-region><text:deletion>${para("deleted")}</text:deletion></text:changed-region></text:tracked-changes>
      <text:sequence-decls><text:sequence-decl text:name="Table"/></text:sequence-decls>
      ${para(`a<text:change text:change-id="c1"/><text:change-start text:change-id="c2"/>b<text:change-end text:change-id="c2"/><office:annotation><dc:creator>Ann</dc:creator><text:p>note</text:p></office:annotation>c<text:script>run()</text:script>`)}`;
    expect(await readBody(body)).toEqual(blocks(p(text("abc"))));
  });

  it("shows what fields, indexes and unknown elements show", async () => {
    const body = `<text:table-of-content><text:table-of-content-source>${para("template")}</text:table-of-content-source><text:index-body><text:index-title>${para("Contents")}</text:index-title>${para('Part<text:tab/><text:page-number>4</text:page-number>')}</text:index-body></text:table-of-content>
      <x:box xmlns:x="urn:x">${para("in a box")}</x:box>${para('<loext:content-control>choice</loext:content-control> <text:ruby><text:ruby-base>漢字</text:ruby-base><text:ruby-text>kanji</text:ruby-text></text:ruby>')}`;
    expect(await readBody(body)).toEqual(blocks(p(text("Contents")), p(text("Part\t4")), p(text("in a box")), p(text("choice 漢字(kanji)"))));
  });

  it("keeps the text of footnotes after a line at the end", async () => {
    const note = (label: string, inner: string) => `<text:note text:note-class="footnote"><text:note-citation>${label}</text:note-citation><text:note-body>${inner}</text:note-body></text:note>`;
    expect(await readBody(`${para(`Claim${note("1", para(`Source${note("2", para("Inner"))}`) + para("More"))} goes on`)}`)).toEqual(
      blocks(p(text("Claim"), text("1", sup), text(" goes on")), hr(), p(text("1", sup), text(" Source"), text("2", sup)), p(text("More")), p(text("2", sup), text(" Inner"))),
    );
  });

  it("joins neighbouring quote paragraphs and code lines, and reads an empty paragraph with a line under it as a rule", async () => {
    const automaticStyles = `<style:style style:name="Line" style:family="paragraph"><style:paragraph-properties fo:border-bottom="0.05pt solid #000000" fo:border-top="none"/></style:style>`;
    expect(await readBody(para("q1", "Quotations") + para("q2", "Quotations") + para("a", "Preformatted_20_Text") + para('<text:s text:c="2"/>b', "Preformatted_20_Text") + para("", "Line") + para("not empty", "Line"), { automaticStyles })).toEqual(
      blocks(quote(p(text("q1")), p(text("q2"))), codeBlock("a\n  b"), hr(), p(text("not empty"))),
    );
  });
});

describe("ODT import: links", () => {
  const hrefs = (imported: Doc) => imported.blocks[0]!.content!.flatMap((inline) => (inline.marks ?? []).map((mark) => mark.attrs?.href));

  it("points links to a bookmark, a heading and a table at their blocks", async () => {
    const link = (href: string) => `<text:a xlink:href="${href}"><text:span text:style-name="Internet_20_link">x</text:span></text:a>-`;
    const imported = await read({
      body: `${para(link("#mark%201") + link("#2.1.Results|outline") + link("#Table1|table") + link("#Gone") + link("https://example.com/"))}
        ${para('<text:bookmark-start text:name="mark 1"/>here<text:bookmark-end text:name="mark 1"/>')}<text:h text:outline-level="2">Results</text:h>
        <table:table table:name="Table1"><table:table-row><table:table-cell>${para("c")}</table:table-cell></table:table-row></table:table>`,
    });
    const [, marked, heading, table] = imported.blocks;
    expect(hrefs(imported)).toEqual([`#${marked!.id}`, `#${heading!.id}`, `#${table!.id}`, "#Gone", "https://example.com/"]);
  });

  it("keeps the text of a link it can't keep", async () => {
    expect(await readBody(para('<text:a xlink:href="javascript:alert(1)">go</text:a> <text:a xlink:href="java&#10;script:alert(1)">on</text:a>'))).toEqual(blocks(p(text("go on"))));
  });
});

describe("ODT import: lists", () => {
  it("reads bullets and numbers by level, with the number a list starts at", async () => {
    expect(await readBody(`<text:list text:style-name="Bullets">${item(para("a") + `<text:list>${item(para("a1"))}</text:list>`)}${item(para("b"))}</text:list><text:list text:style-name="Numbers"><text:list-item text:start-value="3">${para("c")}</text:list-item>${item(para("d"))}</text:list>`)).toEqual(
      blocks(ul(li(p(text("a")), ul(li(p(text("a1"))))), li(p(text("b")))), { ...ol(li(p(text("c"))), li(p(text("d")))), attrs: { start: 3 } }),
    );
  });

  it("goes on with an item after a deeper level, an unnumbered paragraph or an indented one", async () => {
    const automaticStyles = `<style:style style:name="Indented" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:margin-left="1.27cm"/></style:style>`;
    const body = `<text:list xml:id="l1" text:style-name="Bullets">${item(para("a"))}${item(`<text:list>${item(para("a1"))}</text:list>`)}<text:list-header>${para("more a")}</text:list-header></text:list>
      ${para("still a", "Indented")}
      <text:list text:continue-list="l1" text:style-name="Bullets">${item(`<text:list>${item(para("a2"))}</text:list>`)}${item(para("b"))}</text:list>`;
    expect(await readBody(body, { automaticStyles })).toEqual(blocks(ul(li(p(text("a")), ul(li(p(text("a1")))), p(text("more a")), p(text("still a")), ul(li(p(text("a2"))))), li(p(text("b"))))));
  });

  it("keeps counting in a list that goes on after other text", async () => {
    const body = `<text:list xml:id="l1" text:style-name="Numbers">${item(para("one"))}${item(para("two"))}</text:list>${para("between")}
      <text:list text:continue-numbering="true" text:style-name="Numbers">${item(para("three"))}</text:list>${para("between")}<text:list text:continue-list="l1" text:style-name="Other">${item(para("x"))}</text:list>
      <text:list text:style-name="Numbers">${item(para("new"))}</text:list>`;
    const starts = ((await readBody(body)) as { type: string; attrs?: { start?: number } }[]).filter(({ type }) => type.endsWith("_list")).map(({ type, attrs }) => [type, attrs?.start]);
    expect(starts).toEqual([["ordered_list", undefined], ["ordered_list", 3], ["bullet_list", undefined], ["ordered_list", undefined]]);
  });

  it("reads checkboxes as tasks, and numbered headings as headings", async () => {
    const boxes = `<text:list-style style:name="Boxes"><text:list-level-style-bullet text:level="1" text:bullet-char="☐"/></text:list-style>`;
    const body = `<text:list text:style-name="Bullets">${item(para("☑ done"))}${item(para("☐ open"))}${item(para("plain"))}</text:list><text:list text:style-name="Boxes">${item(para("boxed"))}</text:list>
      <text:list text:style-name="Numbers">${item('<text:h text:outline-level="1">One</text:h>')}${item(`<text:list>${item('<text:h text:outline-level="2">One point one</text:h>')}</text:list>`)}</text:list>`;
    expect(await readBody(body, { styles: officeStyles + boxes })).toEqual(
      blocks(tasks(task(true, p(text("done"))), task(false, p(text("open")))), ul(li(p(text("plain")))), tasks(task(false, p(text("boxed")))), h(1, text("One")), h(2, text("One point one"))),
    );
  });

  it("reads a list written as paragraphs that name their list", async () => {
    const numbered = (value: string) => `<text:numbered-paragraph text:style-name="Numbers" text:list-id="n">${para(value)}</text:numbered-paragraph>`;
    expect(await readBody(numbered("a") + numbered("b") + para("after"))).toEqual(blocks(ol(li(p(text("a"))), li(p(text("b")))), p(text("after"))));
  });
});

describe("ODT import: tables", () => {
  const cell = (value: string, attrs = "") => `<table:table-cell ${attrs}>${para(value)}</table:table-cell>`;
  const covered = "<table:covered-table-cell/>";
  const row = (...cells: string[]) => `<table:table-row>${cells.join("")}</table:table-row>`;
  /** Each row's cells as "text@column colspan×rowspan". */
  const layout = (imported: Doc) => {
    expectValid(imported);
    const table = imported.blocks.find((block) => block.type === "table")!;
    const ids = table.children!.filter(({ type }) => type === "table_column").map(({ id }) => id);
    return table.children!.filter(({ type }) => type === "table_row").map((r) => r.children!.map((c) => `${(c.children![0]!.content![0] as { text?: string } | undefined)?.text ?? ""}@${ids.indexOf(c.attrs!.column as string)} ${c.attrs!.colspan}×${c.attrs!.rowspan}`));
  };

  it("reads merged and repeated cells, and rows in groups", async () => {
    const imported = await read({
      body: `<table:table><table:table-column table:number-columns-repeated="3"/><table:table-header-rows>${row(cell("h", 'table:number-columns-spanned="2" table:number-rows-spanned="1"'), covered, cell("i"))}</table:table-header-rows>
        <table:table-row-group><table:table-rows>${row(cell("a", 'table:number-rows-spanned="2" table:number-columns-spanned="1"'), cell("b", 'table:number-columns-repeated="2"'))}${row(covered, cell("c"))}</table:table-rows></table:table-row-group></table:table>`,
    });
    expect(layout(imported)).toEqual([["h@0 2×1", "i@2 1×1"], ["a@0 1×2", "b@1 1×1", "b@2 1×1"], ["c@1 1×1", "@2 1×1"]]);
    expect(imported.blocks[0]!.children!.filter(({ type }) => type === "table_row").map(({ attrs }) => attrs!.header)).toEqual([true, false, false]);
  });

  it("makes merged cells smaller where the file has other cells, and keeps every cell's text", async () => {
    const spanning = (columns: number, rows: number) => `table:number-columns-spanned="${columns}" table:number-rows-spanned="${rows}"`;
    const imported = await read({ body: `<table:table>${row(cell("a", spanning(3, 9)), cell("b"), covered)}${row(cell("c", spanning(1, 2)), cell("d", spanning(9999999, 9999999)))}${row(covered, `<table:covered-table-cell/>`, cell("e"))}</table:table>` });
    const cells = layout(imported).flat();
    expect(cells.map((entry) => entry[0]).filter((letter) => letter !== "@")).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("takes header columns and alignment from the styles LibreOffice keeps", async () => {
    const automaticStyles = `<style:style style:name="R" style:family="paragraph" style:parent-style-name="Standard"><style:paragraph-properties fo:text-align="end"/></style:style>
      <style:style style:name="C" style:family="table-column"><style:table-column-properties style:column-width="2.54cm"/></style:style>`;
    const head = (value: string) => `<table:table-cell>${para(value, "Table_20_Heading")}</table:table-cell>`;
    const right = (value: string) => `<table:table-cell>${para(value, "R")}</table:table-cell>`;
    const imported = await read({ automaticStyles, body: `<table:table><table:table-column table:style-name="C" table:number-columns-repeated="2"/><table:table-header-rows>${row(head("x"), right("y"))}</table:table-header-rows>${row(head("n"), right("1"))}${row(head("m"), right("2"))}</table:table>` });
    expect(imported.blocks[0]!.children!.slice(0, 2).map(({ attrs }) => attrs)).toEqual([{ width: 96, header: true, align: null }, { width: 96, header: false, align: "right" }]);
  });

  it("refuses tables past the limits, and reads tables nested too deep as their content", async () => {
    await expect(read({ body: `<table:table><table:table-column table:number-columns-repeated="101"/>${row(cell("a"))}</table:table>` })).rejects.toMatchObject({ code: "too_large" });
    await expect(read({ body: `<table:table>${row(`<table:table-cell table:number-columns-repeated="999999999"/>`)}</table:table>` })).rejects.toMatchObject({ code: "too_large" });
    await expect(read({ body: `<table:table><table:table-row table:number-rows-repeated="1048576">${cell("a")}</table:table-row></table:table>` })).rejects.toMatchObject({ code: "too_large" });
    let nested = para("innermost");
    for (let depth = 0; depth < 8; depth++) nested = `<table:table>${row(`<table:table-cell>${nested}</table:table-cell>`)}</table:table>`;
    const imported = await read({ body: nested });
    expectValid(imported);
    expect(JSON.stringify(imported)).toContain("innermost");
  });
});

describe("ODT import: pictures", () => {
  const frame = (inner: string, attrs = "") => `<draw:frame svg:width="1in" svg:height="0.5in" ${attrs}>${inner}</draw:frame>`;
  const picture = (href: string) => `<draw:image xlink:href="${href}"/>`;

  it("splits a paragraph around its pictures, and reads their size and description", async () => {
    const files = { "Pictures/a b.png": pngBytes };
    const seen: string[] = [];
    const imported = await importOdt(buildOdt({ files, body: para(`before${frame(picture("Pictures/a%20b.png") + "<svg:title>Title</svg:title><svg:desc>A dot</svg:desc>")}after`) }), { uploadImage: (_, mime) => (seen.push(mime), "https://img.example/1") });
    expect(withoutIds(imported)).toEqual(blocks(p(text("before")), { id: "i", type: "image", attrs: { src: "https://img.example/1", alt: "A dot", width: 96, height: 48 } }, p(text("after"))));
    expect(seen).toEqual(["image/png"]);
    expect(((await read({ files, body: para(frame(picture("./Pictures/a%20b.png"))) })).blocks[0]!.attrs as { src: string }).src).toBe(pngDataUrl);
  });

  it("reads text boxes, captions around a picture and groups of shapes", async () => {
    const files = { "Pictures/1.png": pngBytes };
    const body = para(frame(`<draw:text-box>${para(`${frame(picture("Pictures/1.png"))}Figure 1`)}</draw:text-box>`)) + para(`<draw:g><draw:custom-shape>${para("in a shape")}</draw:custom-shape></draw:g>`);
    expect(((await readBody(body, { files })) as { type: string }[]).map(({ type }) => type)).toEqual(["image", "paragraph", "paragraph"]);
  });

  it("shows an embedded object's stand-in when browsers can, and its description otherwise", async () => {
    const object = (href: string) => para(frame(`<draw:object xlink:href="./Object 1"/>${picture(href)}<svg:desc>E = mc²</svg:desc>`));
    const imported = await readBody(object("./ObjectReplacements/Object 1") + object("./ObjectReplacements/Object 2") + object("missing.png"), { files: { "ObjectReplacements/Object 1": pngBytes, "ObjectReplacements/Object 2": strToU8("VCLMTF") } });
    expect((imported as { type: string }[]).map(({ type }) => type)).toEqual(["image", "paragraph", "paragraph"]);
  });

  it("links pictures on the web, and never a file or a script address", async () => {
    const imported = await read({ body: para(frame(picture("https://example.com/a.png"))) + para(frame(picture("file:///etc/passwd"))) + para(frame(picture("javascript:alert(1)"))) });
    expect(imported.blocks.map(({ type, attrs }) => [type, attrs?.src])).toEqual([["image", "https://example.com/a.png"], ["paragraph", undefined], ["paragraph", undefined]]);
  });
});

describe("ODT import: files it refuses", () => {
  it("says what is wrong and what to do", async () => {
    const encrypted = `<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="content.xml"><manifest:encryption-data/></manifest:file-entry></manifest:manifest>`;
    const cases: [Uint8Array, string, RegExp][] = [
      [strToU8("not a zip"), "not_an_odt", /zip/],
      [zipSync({ "word/document.xml": strToU8("<a/>") }), "not_an_odt", /content\.xml/],
      [zipSync({ "content.xml": strToU8(`<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"><office:body><office:spreadsheet/></office:body></office:document-content>`) }), "not_an_odt", /spreadsheet/],
      [zipSync({ "content.xml": strToU8("<a><b></a>") }), "invalid_xml", /content\.xml/],
      [buildOdt({ body: "", files: { "META-INF/manifest.xml": strToU8(encrypted), "content.xml": new Uint8Array(50).fill(200) } }), "not_an_odt", /password/],
    ];
    for (const [file, code, message] of cases) await expect(importOdt(file)).rejects.toMatchObject({ name: "OdtImportError", code, message: expect.stringMatching(message), fix: expect.stringMatching(/\.$/) });
  });

  it("skips a DOCTYPE and expands no entity it declares", async () => {
    const xml = `<!DOCTYPE x [<!ENTITY big "aaaaaaaaaa"><!ENTITY f SYSTEM "file:///etc/passwd">]><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>&big;&f;</text:p></office:text></office:body></office:document-content>`;
    expect(withoutIds(await importOdt(zipSync({ "content.xml": strToU8(xml) })))).toEqual(blocks(p(text("&big;&f;"))));
  });

  it("refuses packages that unpack to more than allowed", async () => {
    const base = buildOdt({ body: para("a") });
    await expect(importOdt(base, { maxUnpackedBytes: 100 })).rejects.toMatchObject({ code: "too_large" });
    await expect(importOdt(sharedEntries(base, 1000, 50))).rejects.toMatchObject({ code: "too_large" });
    await expect(importOdt(zipWithDeflatedEntry(base, "Pictures/x.png", expandingDeflateBlock(100_000), 1000))).rejects.toMatchObject({ code: "not_an_odt" });
  });
});

describe("ODT import: the worst files, in time", () => {
  const many = (count: number, value: (index: number) => string) => Array.from({ length: count }, (_, index) => value(index)).join("");
  const nested = (depth: number, open: string, inner: string, close: string) => open.repeat(depth) + inner + close.repeat(depth);
  const chain = many(3_000, (i) => `<style:style style:name="S${i}" style:family="text" style:parent-style-name="S${i + 1}"/><style:style style:name="Q${i}" style:family="paragraph" style:parent-style-name="Q${(i + 1) % 3_000}"/>`);
  const table = (inner: string) => `<table:table>${inner}</table:table>`;
  const ownNumbers = `<text:list-style style:name="Molat_20_numbers" style:display-name="Molat numbers"><text:list-level-style-number text:level="1" style:num-format="1"/></text:list-style>`;
  /** Each reads to a valid document or fails with the package's own error. */
  const files: Record<string, OdtFixtureParts> = {
    "styles based on each other in long chains and loops": { automaticStyles: chain, body: many(3_000, (i) => `<text:p text:style-name="Q${i}"><text:span text:style-name="S${i}">x</text:span></text:p>`) },
    "quotes nested deeper than blocks may": { body: nested(240, '<text:section text:name="Blockquote 1">', para("bottom"), "</text:section>") + para("after") },
    "lists nested deeper than blocks may": { body: many(100, () => nested(120, "<text:list><text:list-item>" , para("bottom"), "</text:list-item></text:list>")) + para("after") },
    "a table continued into the deepest list, and a deep box in an indented paragraph": {
      automaticStyles: `<style:style style:name="Indented" style:family="paragraph"><style:paragraph-properties fo:margin-left="9in"/></style:style>`,
      styles: ownNumbers,
      body: nested(48, `<text:list text:style-name="Molat_20_numbers">`+`<text:list-item>`, `${para("x")}`, "</text:list-item></text:list>") + table(`<table:table-row><table:table-cell>${nested(120, "<text:list><text:list-item>", para("y"), "</text:list-item></text:list>")}</table:table-cell></table:table-row>`) +
        nested(48, `<text:list text:continue-numbering="true" text:style-name="Molat_20_numbers"><text:list-header>`, para("z"), "</text:list-header></text:list>") + `<text:p text:style-name="Indented"><draw:frame><draw:text-box>${nested(110, "<text:list><text:list-item>", para("w"), "</text:list-item></text:list>")}</draw:text-box></draw:frame></text:p>`,
    },
    "spans nested as deep as XML may": { body: many(300, () => `<text:p>${nested(240, '<text:span text:style-name="Strong_20_Emphasis">', "x", "</text:span>")}</text:p>`) },
    "a long run of continued lists": { body: many(6_000, () => `<text:list text:continue-numbering="true" text:style-name="Molat_20_numbers"><text:list-header>${para("a")}</text:list-header>${item(para("b"))}</text:list>${table(`<table:table-row><table:table-cell/></table:table-row>`)}`), styles: ownNumbers },
    "one item that goes on many times": { body: `<text:list text:continue-numbering="true" text:style-name="Molat_20_numbers">${item(para("a"))}${"<text:list-header><text:p>b</text:p></text:list-header>".repeat(20_000)}</text:list>`, styles: ownNumbers },
    "one item whose list goes on around a table many times": {
      body: `<text:list text:style-name="Molat_20_numbers">${item(para("a"))}${`<text:list-header><text:list text:continue-numbering="true" text:style-name="Molat_20_numbers">${item(para("b"))}</text:list>${table("<table:table-row><table:table-cell/></table:table-row>")}</text:list-header>`.repeat(6_000)}</text:list>`,
      styles: ownNumbers,
    },
    "lists that would go on around blocks too deep for them": {
      body: `<text:list text:style-name="Molat_20_numbers">${item(para("a"))}</text:list>${table(`<table:table-row><table:table-cell/></table:table-row>`)}${nested(99, '<text:section text:name="Blockquote 1">', para("x"), "</text:section>")}${many(25_000, () => `${para("y")}<text:list text:continue-numbering="true" text:style-name="Molat_20_numbers"/>`)}`,
      styles: ownNumbers,
    },
    "bookmarks before many shapes": { body: `<text:p>${many(20_000, (i) => `<text:bookmark text:name="b${i}"/>`)}${`<draw:frame><draw:text-box>${para("s")}</draw:text-box></draw:frame>`.repeat(20_000)}</text:p>` },
    "deeper lists one after another": { body: many(5_000, () => `<text:list text:continue-numbering="true" text:style-name="Bullets">${item(`<text:list>${item(para("x"))}</text:list>`)}</text:list>`) },
    "merged cells that all overlap": { body: table(many(400, () => `<table:table-row>${'<table:table-cell table:number-columns-spanned="50" table:number-rows-spanned="900"/>'.repeat(50)}</table:table-row>`)) },
    "links and bookmarks by the thousand": { body: many(10_000, (i) => `<text:p><text:bookmark text:name="b${i}"/><text:a xlink:href="#b${10_000 - i}">x</text:a><text:a xlink:href="#${"1.".repeat(20)}x|outline">y</text:a></text:p>`) },
    "a heading link that is one long number": { body: `<text:p>${many(20, () => `<text:a xlink:href="#${"1".repeat(20_000)}|outline">y</text:a>`)}</text:p>` },
    "white space and characters that need care": { body: `<text:p>${" \n\t".repeat(100_000)}</text:p><text:p>${"☐ &amp;".repeat(40_000)}</text:p>` },
    "notes in notes": { body: many(200, () => `<text:p>${nested(60, "<text:note><text:note-citation>1</text:note-citation><text:note-body><text:p>", "x", "</text:p></text:note-body></text:note>")}</text:p>`) },
    "pictures that are not there": { body: many(8_000, (i) => `<text:p><draw:frame><draw:image xlink:href="Pictures/${i}.png"/></draw:frame></text:p>`) },
  };
  it.each(Object.entries(files))("%s", async (_name, parts) => {
    const file = buildOdt({ styles: officeStyles, ...parts });
    await importOdt(file);
    const { ms, value } = await timeFastestAsync(() => importOdt(file));
    expect(ms).toBeLessThan(timeBudgetMs());
    expectValid(value);
  });

  it.each([
    ["notes", `<text:p>${"<text:note><text:note-body><text:p>n</text:p></text:note-body></text:note>".repeat(130_000)}</text:p>`],
    ["paragraphs in a note", `<text:p><text:note><text:note-body>${"<text:p>n</text:p>".repeat(130_000)}</text:note-body></text:note></text:p>`],
  ])("reads more %s than a function call takes arguments", async (_name, body) => {
    // The paragraph, a rule, and the notes.
    expect((await importOdt(buildOdt({ body }))).blocks).toHaveLength(130_002);
  });

  it.each([
    ["spaces", `<text:p>${'<text:s text:c="999999999"/>'.repeat(100)}</text:p>`],
    ["cells", table(`<table:table-row table:number-rows-repeated="1000"><table:table-cell table:number-columns-repeated="100">${para("x".repeat(100_000))}</table:table-cell></table:table-row>`)],
    ["rows of nested tables", table(`<table:table-row table:number-rows-repeated="600"><table:table-cell>${table(`<table:table-row table:number-rows-repeated="600"><table:table-cell table:number-columns-repeated="90"/></table:table-row>`)}</table:table-cell></table:table-row>`)],
  ])("refuses a small file that stands for a huge document: %s", async (_name, body) => {
    const file = buildOdt({ body });
    const { ms } = await timeFastestAsync(() => expect(importOdt(file)).rejects.toMatchObject({ code: "too_large" }));
    expect(ms).toBeLessThan(timeBudgetMs());
  });
});
