// What Word documents hold that Molat has no block for: it is kept as text where it was, or reported (#61, #478).
import { strToU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { createEditor, type Block, type Doc } from "@molat/engine";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { exportDocx, importDocx, importDocxWithReview } from "../src/index.ts";
import { bold, buildDocx, codeBlock, doc, li, ol, p, pngBytes, quote, text, ul, unzipText, withoutIds, wordNamespaces } from "./kit.ts";
import { trackedChangeProblems } from "./word-review.ts";

const run = (value: string) => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`;
const para = (value: string) => `<w:p>${run(value)}</w:p>`;
const part = (name: string, inner: string) => strToU8(`<?xml version="1.0" encoding="UTF-8"?><w:${name} ${wordNamespaces}>${inner}</w:${name}>`);
/** Each block with text, as `type text`, in document order. */
const linesOf = ({ blocks }: Doc): string[] =>
  blocks.flatMap(function lines(block: Block): string[] {
    const own = (block.content ?? []).map((inline) => ("text" in inline ? inline.text : `<${inline.type}>`)).join("");
    return [...(own || !block.children ? [`${block.type}${own ? ` ${own}` : ""}`] : []), ...(block.children ?? []).flatMap(lines)];
  });

describe("notes", () => {
  it("numbers footnotes and endnotes in the text and puts them after it, with their links", async () => {
    const reference = (kind: string, id: number) => `<w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:${kind}Reference w:id="${id}"/></w:r>`;
    const file = buildDocx({
      body: `<w:p>${run("First")}${reference("footnote", 2)}${run(" and second")}${reference("endnote", 1)}${run(", first again")}${reference("footnote", 2)}</w:p>`,
      rels: { rIdF: ["footnotes", "footnotes.xml"], rIdE: ["endnotes", "endnotes.xml"] },
      media: {
        "word/footnotes.xml": part("footnotes", `<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:id="2"><w:p><w:r><w:footnoteRef/></w:r>${run(" See ")}<w:hyperlink r:id="rId1">${run("the site")}</w:hyperlink></w:p>${para("More of it")}</w:footnote><w:footnote w:id="3">${para("Nobody refers to this")}</w:footnote>`),
        "word/_rels/footnotes.xml.rels": strToU8(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com/a" TargetMode="External"/></Relationships>`),
        "word/endnotes.xml": part("endnotes", `<w:endnote w:id="1"><w:p><w:r><w:endnoteRef/><w:tab/></w:r>${run("The end")}</w:p></w:endnote>`),
      },
    });
    const sup = { type: "superscript" };
    expect(withoutIds(await importDocx(file))).toEqual([
      { type: "paragraph", content: [text("First"), text("[1]", sup), text(" and second"), text("[2]", sup), text(", first again"), text("[1]", sup)] },
      { type: "horizontal_rule" },
      { type: "paragraph", content: [text("[1] See "), text("the site", { type: "link", attrs: { href: "https://example.com/a" } })] },
      { type: "paragraph", content: [text("More of it")] },
      { type: "paragraph", content: [text("[2] The end")] },
    ]);
  });

  it("keeps the number of a note the file doesn't have", async () => {
    expect(linesOf(await importDocx(buildDocx({ body: `<w:p>${run("a")}<w:r><w:footnoteReference w:id="9"/></w:r></w:p>` })))).toEqual(["paragraph a[1]", "horizontal_rule", "paragraph [1]"]);
  });
});

describe("notes that can't be read", () => {
  const body = `<w:p>${run("a")}<w:r><w:footnoteReference w:id="1"/></w:r></w:p>`;
  const rels = { rIdF: ["footnotes", "footnotes.xml"] } as const;

  it("imports the body and reports the notes when their part is broken", async () => {
    const { doc: result, leftOut } = await importDocxWithReview(buildDocx({ body, rels, media: { "word/footnotes.xml": strToU8("<w:footnotes><w:footnote>") } }));
    expect(linesOf(result)).toEqual(["paragraph a[1]", "horizontal_rule", "paragraph [1]"]);
    expect(leftOut).toEqual([{ kind: "footnotes", text: "" }]);
  });

  it("keeps the text of the notes when their links are broken", async () => {
    const link = `<w:footnote w:id="1"><w:p><w:hyperlink r:id="rId1">${run("the site")}</w:hyperlink></w:p></w:footnote>`;
    const file = buildDocx({ body, rels, media: { "word/footnotes.xml": part("footnotes", link), "word/_rels/footnotes.xml.rels": strToU8("<Relationships><Relationship") } });
    expect(linesOf(await importDocx(file))).toEqual(["paragraph a[1]", "horizontal_rule", "paragraph [1] the site"]);
  });
});

it("writes the value of an old form's list once, whether the file stores it as text too or not", async () => {
  const char = (type: string, data = "") => `<w:r><w:fldChar w:fldCharType="${type}">${data}</w:fldChar></w:r>`;
  const list = `<w:ffData><w:ddList><w:result w:val="1"/><w:listEntry w:val="Red"/><w:listEntry w:val="Blue"/></w:ddList></w:ffData>`;
  const start = `${char("begin", list)}<w:r><w:instrText> FORMDROPDOWN </w:instrText></w:r>`;
  const body =
    `<w:p>${run("Color: ")}${start}${char("separate")}${run("Blue")}${char("end")}${run(".")}</w:p>` +
    `<w:p>${run("Color: ")}${start}${char("separate")}${char("end")}${run(".")}</w:p>` +
    `<w:p>${run("Color: ")}${start}</w:p>`;
  expect(linesOf(await importDocx(buildDocx({ body })))).toEqual(["paragraph Color: Blue.", "paragraph Color: Blue.", "paragraph Color: Blue"]);
});

it("reports a header and a chart once when the file names them in several spellings", async () => {
  const chart = (id: string) => `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="G"/><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="${id}"/></wp:inline></w:drawing></w:r></w:p>`;
  const file = buildDocx({
    body: para("x") + chart("c1") + chart("c2"),
    rels: { h1: ["header", "header1.xml"], h2: ["header", "Header1.xml"], h3: ["header", "HEADER1.XML"], c1: ["chart", "charts/chart1.xml"], c2: ["chart", "charts/Chart1.xml"] },
    media: { "word/header1.xml": part("hdr", para("Acme")), "word/charts/chart1.xml": strToU8(`<a:t xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">Sales</a:t>`) },
  });
  expect((await importDocxWithReview(file)).leftOut).toEqual([{ kind: "chart", text: "Sales" }, { kind: "header", text: "Acme" }]);
});

describe("text that stands beside a paragraph", () => {
  const box = (inner: string) => `<w:txbxContent>${inner}</w:txbxContent>`;
  const shape = `<w:drawing><wp:anchor><wp:docPr id="1" name="Box"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">${box(para("In the box"))}</a:graphicData></a:graphic></wp:anchor></w:drawing>`;

  it("reads text boxes once, also when the file has them in two forms, and pictures in them", async () => {
    const both = `<mc:AlternateContent><mc:Choice Requires="wps">${shape}</mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox>${box(para("In the box"))}</v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent>`;
    for (const drawing of [shape, both, `<mc:AlternateContent><mc:Choice Requires="wps">${shape}</mc:Choice><mc:Fallback/></mc:AlternateContent>`, `<mc:AlternateContent><mc:Choice Requires="wps">${shape}</mc:Choice><mc:Fallback><w:pict></w:pict></mc:Fallback></mc:AlternateContent>`]) {
      const { doc: result, leftOut } = await importDocxWithReview(buildDocx({ body: `<w:p>${run("Before ")}<w:r>${drawing}</w:r>${run("after")}</w:p>` }));
      expect(linesOf(result)).toEqual(["paragraph Before after", "paragraph In the box"]);
      expect(leftOut).toEqual([]);
    }
    const picture = `<w:p><w:r><w:pict><v:shape style="width:10pt;height:10pt"><v:imagedata r:id="rIdImg"/></v:shape></w:pict></w:r></w:p>`;
    const withPicture = buildDocx({ body: `<w:p><w:r><w:pict><v:shape><v:textbox>${box(picture + para("Below"))}</v:textbox></v:shape></w:pict></w:r></w:p>`, rels: { rIdImg: ["image", "media/image1.png"] }, media: { "word/media/image1.png": pngBytes } });
    expect(linesOf(await importDocx(withPicture))).toEqual(["image", "paragraph Below"]);
  });

  it("keeps a heading whole around a box, and a box beside a picture there", async () => {
    const styled = (pPr: string, inner: string) => `<w:p><w:pPr>${pPr}</w:pPr>${inner}</w:p>`;
    const around = `${run("The sentence goes ")}<w:r>${shape}</w:r>${run("on and ends.")}`;
    const picture = `<w:r><w:pict><v:shape style="width:10pt;height:10pt"><v:imagedata r:id="rIdImg"/></v:shape></w:pict></w:r>`;
    const read = async (body: string) => linesOf(await importDocx(buildDocx({ body, rels: { rIdImg: ["image", "media/image1.png"] }, media: { "word/media/image1.png": pngBytes } })));
    expect(await read(styled(`<w:outlineLvl w:val="0"/>`, around))).toEqual(["heading The sentence goes on and ends.", "paragraph In the box"]);
    expect(await read(`<w:p>${run("a")}${picture}<w:r>${shape}</w:r>${run("b")}</w:p>`)).toEqual(["paragraph a", "image", "paragraph In the box", "paragraph b"]);
    expect(await read(`<w:p><w:r>${shape}</w:r></w:p>${para("next")}`)).toEqual(["paragraph In the box", "paragraph next"]);
  });

  it("doesn't take the text of a box for that of its paragraph when a tracked change is read", async () => {
    const by = `w:id="1" w:author="Jane"`;
    const body = `<w:p><w:pPr><w:rPr><w:ins ${by}/></w:rPr></w:pPr>${run("One")}<w:r>${shape}</w:r></w:p>${para("Two")}`;
    const { blocks } = await importDocx(buildDocx({ body }));
    expect(blocks.map((block) => [block.suggestion?.kind, block.suggestion?.from])).toEqual([[undefined, undefined], ["split", blocks[0]!.id], [undefined, undefined]]);
  });

  it("joins paragraphs with each other and not with a box between them, when changes are accepted or rejected", async () => {
    const changed = (kind: "ins" | "del", inner: string, id = 1) => `<w:p><w:pPr><w:rPr><w:${kind} w:id="${id}" w:author="Jane"/></w:rPr></w:pPr>${inner}</w:p>`;
    const boxed = `<w:r>${shape}</w:r>`;
    const gone = `<w:del w:id="9" w:author="Jane"><w:r><w:delText>gone</w:delText></w:r></w:del>`;
    const numbered = (kind: string, inner: string) => `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>${kind}</w:pPr>${inner}</w:p>`;
    const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
    const resolved = async (body: string, command: "acceptSuggestions" | "rejectSuggestions") => {
      const { doc: read, suggestions } = await importDocxWithReview(buildDocx({ body, numbering }));
      const editor = createEditor({ doc: read, actor: { kind: "user", id: "ana" } });
      expect(editor.command(command, { suggestions: suggestions.map(({ suggestion }) => suggestion) })).toMatchObject({ ok: true });
      return linesOf(editor.doc);
    };
    for (const [kind, command] of [["del", "acceptSuggestions"], ["ins", "rejectSuggestions"]] as const) {
      const box = "paragraph In the box";
      expect(await resolved(changed(kind, run("a") + boxed + run("b")) + para("next") + para("end"), command), kind).toEqual(["paragraph abnext", box, "paragraph end"]);
      expect(await resolved(changed(kind, run("a") + boxed) + changed(kind, boxed + run("b"), 2) + para("c"), command), kind).toEqual(["paragraph abc", box, box]);
      expect(await resolved(numbered(`<w:rPr><w:${kind} w:id="1" w:author="Jane"/></w:rPr>`, run("a") + boxed) + numbered("", run("b")), command), kind).toEqual(["paragraph ab", box]);
    }
    expect(await resolved(changed("del", run("a") + boxed) + changed("del", gone, 2) + para("b"), "acceptSuggestions")).toEqual(["paragraph ab", "paragraph In the box"]);
    // Nothing joins here, so the box stays where it was.
    expect(await resolved(`<w:p>${run("a")}${boxed}</w:p>` + changed("del", gone, 2) + para("b"), "acceptSuggestions")).toEqual(["paragraph a", "paragraph In the box", "paragraph b"]);
  });
});

it("reads equations as math, and form fields and readings above text as text", async () => {
  const m = (name: string, inner: string) => `<m:${name}>${inner}</m:${name}>`;
  const t = (value: string) => m("r", m("t", value));
  const equation = m("oMath", m("sSup", m("e", t("x")) + m("sup", t("2"))) + t("=") + m("f", m("num", t("a+b")) + m("den", t("c"))) + t("+") + m("rad", m("deg", "") + m("e", t("y"))));
  const field = (data: string) => `<w:r><w:fldChar w:fldCharType="begin"><w:ffData>${data}</w:ffData></w:fldChar></w:r><w:r><w:instrText> FORM </w:instrText></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  const body =
    `<w:p>${run("So ")}${equation}</w:p>${m("oMathPara", equation)}` +
    `<w:p>${field(`<w:checkBox><w:default w:val="1"/></w:checkBox>`)}${run(" yes ")}${field(`<w:checkBox><w:default w:val="0"/></w:checkBox>`)}${run(" no ")}${field(`<w:ddList><w:result w:val="1"/><w:listEntry w:val="Red"/><w:listEntry w:val="Blue"/></w:ddList>`)}</w:p>` +
    `<w:p><w:r><w:ruby><w:rt>${run("かんじ")}</w:rt><w:rubyBase>${run("漢字")}</w:rubyBase></w:ruby></w:r></w:p>`;
  const namespaces = `${wordNamespaces} xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"`;
  expect(linesOf(await importDocx(buildDocx({ body, namespaces })))).toEqual(["paragraph So <math>", "math_block", "paragraph ☒ yes ☐ no Blue", "paragraph 漢字(かんじ)"]);
});

describe("equations kept as text", () => {
  const m = (name: string, inner: string) => `<m:${name}>${inner}</m:${name}>`;
  const t = (value: string) => m("r", m("t", value));
  const namespaces = `${wordNamespaces} xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"`;
  const by = `w:id="1" w:author="Jane" w:date="2026-01-02T03:04:05Z"`;
  const contentOf = async (equation: string) => (await importDocx(buildDocx({ namespaces, body: `<w:p>${m("oMath", equation)}</w:p>` }))).blocks[0]!.content!;
  /** The text with `+` before what is suggested as new and `-` before what is suggested to go. */
  const tracked = async (equation: string) => (await contentOf(equation)).map((inline) => `${(inline.marks ?? []).map(({ type }) => (type === "insertion" ? "+" : "-")).join("")}${"text" in inline ? inline.text : "?"}`);

  it("keeps the rows of an array apart and reads limits as an index", async () => {
    // TeX Molat can't draw keeps an equation as text.
    const tooLong = t("+".repeat(10_001));
    const lineOf = async (equation: string) => (await contentOf(equation + tooLong)).map((inline) => ("text" in inline ? inline.text.replace(/\++$/, "") : "?"));
    expect(await lineOf(m("eqArr", m("e", t("x=1")) + m("e", t("y=2"))))).toEqual(["x=1; y=2"]);
    expect(await lineOf(m("func", m("fName", m("limLow", m("e", t("lim")) + m("lim", t("n→0")))) + m("e", t("f"))))).toEqual(["lim_(n→0) f"]);
    expect(await lineOf(m("limUpp", m("e", t("x")) + m("lim", t("n"))))).toEqual(["x^n"]);
  });

  it("keeps the changes tracked in an equation, those to a whole fraction too", async () => {
    expect(await tracked(`${t("a=")}<w:del ${by}>${t("old")}</w:del><w:ins ${by}>${t("new")}</w:ins>`)).toEqual(["a=", "-old", "+new"]);
    expect(await tracked(m("sSup", m("e", t("x")) + m("sup", `<w:del ${by}>${t("2")}</w:del><w:ins ${by}>${t("3")}</w:ins>`)))).toEqual(["x^", "-2", "+3"]);
    const fraction = m("f", m("fPr", m("ctrlPr", `<w:ins ${by}><w:rPr/></w:ins>`)) + m("num", `<w:ins ${by}>${t("a+b")}</w:ins>`) + m("den", `<w:ins ${by}>${t("c")}</w:ins>`));
    const content = await contentOf(t("y=") + fraction);
    expect(content.map((inline) => ("text" in inline ? inline.text : "?"))).toEqual(["y=", "(a+b)/c"]);
    expect(content[1]!.marks!.map(({ type }) => type)).toEqual(["insertion"]);
  });

  it("reads many tracked changes deep in fractions within the time limit", async () => {
    const changes = Array.from({ length: 3000 }, (_, i) => `<w:${i % 2 ? "ins" : "del"} ${by}>${t("x")}</w:${i % 2 ? "ins" : "del"}>`).join("");
    const deep = `<m:f><m:num>`.repeat(120) + changes + `</m:num></m:f>`.repeat(120);
    const file = buildDocx({ namespaces, body: `<w:p>${m("oMath", deep)}</w:p>` });
    const { ms } = await timeFastestAsync(() => importDocx(file));
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("reads an equation with very many parts in one place, or in many changes, within the time limit", async () => {
    const cells = m("m", m("mr", m("e", "").repeat(80_000)));
    const nested = `<w:ins ${by}>`.repeat(200) + `<w:del ${by}>${t("x")}</w:del><w:ins ${by}>${t("y")}</w:ins>`.repeat(6_000) + `</w:ins>`.repeat(200);
    for (const [name, equation] of Object.entries({ cells, nested })) {
      const file = buildDocx({ namespaces, body: `<w:p>${m("oMath", equation)}</w:p>` });
      const { ms } = await timeFastestAsync(() => importDocx(file));
      expect(ms, name).toBeLessThan(timeBudgetMs());
    }
  });
});

describe("tables", () => {
  it("reads rows and cells that content controls wrap", async () => {
    const sdt = (inner: string) => `<w:sdt><w:sdtPr><w:tag w:val="form"/></w:sdtPr><w:sdtContent>${inner}</w:sdtContent></w:sdt>`;
    const cell = (value: string) => `<w:tc>${para(value)}</w:tc>`;
    const body = `<w:tbl><w:tr>${cell("Name")}${sdt(cell("Ann"))}</w:tr>${sdt(sdt(`<w:tr>${cell("City")}${cell("Rome")}</w:tr>`))}</w:tbl>`;
    const [table] = (await importDocx(buildDocx({ body }))).blocks;
    const rows = table!.children!.filter((child) => child.type === "table_row");
    expect(rows.map((row) => linesOf({ blocks: row.children! }))).toEqual([["paragraph Name", "paragraph Ann"], ["paragraph City", "paragraph Rome"]]);
  });

  it("keeps what is in a cell that a merge covers", async () => {
    const cell = (merge: string, inner: string) => `<w:tc><w:tcPr><w:vMerge${merge}/></w:tcPr>${inner}</w:tc>`;
    const body = `<w:tbl><w:tr>${cell(` w:val="restart"`, para("Top"))}<w:tc>${para("1")}</w:tc></w:tr><w:tr>${cell("", para("Covered"))}<w:tc>${para("2")}</w:tc></w:tr><w:tr>${cell("", "<w:p/>")}<w:tc>${para("3")}</w:tc></w:tr></w:tbl>`;
    const [table] = (await importDocx(buildDocx({ body }))).blocks;
    const first = table!.children!.find((child) => child.type === "table_row")!.children![0]!;
    expect(first.attrs!.rowspan).toBe(3);
    expect(linesOf({ blocks: [first] })).toEqual(["paragraph Top", "paragraph Covered"]);
  });
});

it("reports headers, footers, charts, diagrams and drawings, each part once", async () => {
  const a = (value: string) => `<a:p><a:r><a:t>${value}</a:t></a:r></a:p>`;
  const root = (name: string, inner: string) => strToU8(`<x:${name} xmlns:x="urn:x" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${inner}</x:${name}>`);
  const graphic = (inner: string, descr = "") => `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="G"${descr}/><a:graphic><a:graphicData>${inner}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  const chart = graphic(`<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rIdChart"/>`);
  const diagram = graphic(`<dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" r:dm="rIdData"/>`);
  const file = buildDocx({
    body: `${para("Text")}${chart}${chart}${diagram}${graphic("", ` descr="An arrow"`)}<w:altChunk r:id="rIdChunk"/>`,
    rels: { rIdH: ["header", "header1.xml"], rIdH2: ["header", "header1.xml"], rIdEmpty: ["header", "header2.xml"], rIdF: ["footer", "footer1.xml"], rIdChart: ["chart", "charts/chart1.xml"], rIdData: ["diagramData", "diagrams/data1.xml"] },
    media: {
      "word/header1.xml": part("hdr", para("Acme Ltd") + para("Confidential")),
      "word/header2.xml": part("hdr", "<w:p/>"),
      "word/footer1.xml": part("ftr", `<w:p>${run("Page ")}${run("1")}</w:p>`),
      "word/charts/chart1.xml": root("chart", a("Sales")),
      "word/diagrams/data1.xml": root("data", a("Plan") + a("Do")),
    },
  });
  const { leftOut } = await importDocxWithReview(file);
  expect(leftOut).toEqual([
    { kind: "chart", text: "Sales" },
    { kind: "diagram", text: "Plan\nDo" },
    { kind: "drawing", text: "An arrow" },
    { kind: "embedded_document", text: "" },
    { kind: "header", text: "Acme Ltd\nConfidential" },
    { kind: "footer", text: "Page 1" },
  ]);
});

it("reads a file whose header or chart part is broken, and reports the pictures of a group that aren't read", async () => {
  const drawing = (inner: string) => `<w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="G"/>${inner}</wp:inline></w:drawing></w:r></w:p>`;
  const body = `${para("Text")}${drawing(`<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rIdChart"/>`)}${drawing(`<a:blip r:embed="rIdImg"/><a:blip r:embed="rIdImg"/>`)}<w:p><w:r><w:pict><v:shape><v:textpath string="DRAFT"/></v:shape></w:pict></w:r></w:p>`;
  const broken = strToU8("<w:hdr><w:p>");
  const { doc: result, leftOut } = await importDocxWithReview(
    buildDocx({ body, rels: { rIdH: ["header", "header1.xml"], rIdChart: ["chart", "charts/chart1.xml"], rIdImg: ["image", "media/image1.png"] }, media: { "word/header1.xml": broken, "word/charts/chart1.xml": broken, "word/media/image1.png": pngBytes } }),
  );
  expect(linesOf(result).slice(0, 1)).toEqual(["paragraph Text"]);
  expect(leftOut).toEqual([{ kind: "chart", text: "" }, { kind: "picture", text: "" }, { kind: "drawing", text: "DRAFT" }]);
});

it("keeps every checkbox of a form line, and the text around a box with a line in it", async () => {
  const checkbox = (value: number) => `<w:sdt><w:sdtPr><w14:checkbox><w14:checked w14:val="${value}"/></w14:checkbox></w:sdtPr><w:sdtContent>${run("x")}</w:sdtContent></w:sdt>`;
  const rule = `<w:p><w:r><w:pict><v:rect o:hr="t"/></w:pict></w:r></w:p>`;
  const body = `<w:p>${run("Agree ")}${checkbox(1)}${run(" or not ")}${checkbox(0)}</w:p><w:p>${run("Around")}<w:r><w:pict><v:shape><v:textbox><w:txbxContent>${para("In")}${rule}</w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p>`;
  expect(linesOf(await importDocx(buildDocx({ body })))).toEqual(["paragraph Agree ☒ or not ☐", "paragraph Around", "paragraph In", "horizontal_rule"]);
});

describe("round trip", () => {
  const roundTrip = async (input: Doc) => withoutIds(await importDocx(await exportDocx(input)));

  it("keeps quotes in list items, between other content and in nested lists", async () => {
    const input = doc(
      ul(
        li(p(text("one")), quote(p(text("quoted")), p(text("twice"))), p(text("after"))),
        li(p(text("two")), ul(li(p(text("inner")), quote(p(text("deep")), ul(li(p(text("list in quote"))))))), quote(p(text("outer again")))),
        li(p(text("three")), quote(quote(p(text("quote in quote"))), codeBlock("x = 1"))),
      ),
      quote(p(text("not in the list"))),
    );
    expect(await roundTrip(input)).toEqual(withoutIds(input));
  });

  it("keeps mentions suggested for removal, and quotes in list items suggested as new, as Word's tracked changes", async () => {
    const author = { kind: "user", id: "Ann" } as const;
    const [deleted, inserted] = (["deletion", "insertion"] as const).map((type) => ({ type, attrs: { suggestion: type, author } }));
    const suggestion = { suggestion: "insertion", author, kind: "insert" } as const;
    const newQuote: Block = { ...quote({ ...p(text("quoted", inserted!)), suggestion }), suggestion };
    const input = doc(p(text("Hi "), { type: "mention", attrs: { id: "u1", label: "Ann" }, marks: [deleted!] }, text("!")), ul(li(p(text("one")), newQuote), li(p(text("two")))));
    const file = await exportDocx(input, { suggestionsAs: "markup" });
    expect(trackedChangeProblems(file)).toEqual([]);
    const back = await importDocx(file);
    expect(back.blocks[0]!.content!.map((inline) => [("text" in inline ? inline.text : inline.type), (inline.marks ?? []).map((mark) => mark.type)])).toEqual([["Hi ", []], ["mention", ["deletion"]], ["!", []]]);
    const item = back.blocks[1]!.children![0]!;
    expect(item.children!.map((block) => block.type)).toEqual(["paragraph", "blockquote"]);
    expect(item.children![1]!.suggestion?.kind).toBe("insert");
  });

  it("keeps a quote that starts a list item, after the empty paragraph with the number", async () => {
    const start = quote(p(text("quoted")));
    expect(await roundTrip(doc(ol(li(start, p(text("then text"))))))).toEqual(withoutIds(doc(ol(li(p(), start, p(text("then text")))))));
  });

  it("keeps mentions, and reads one whose text was changed as text", async () => {
    const mention = (id: string, label: string | null) => ({ type: "mention", attrs: { id, label } });
    const long = "u".repeat(80);
    const input = doc(p(text("Hi "), mention("u1", "Ann Lee"), text(" and "), { ...mention("u:2", null), marks: [bold] }, text("!")));
    expect(await roundTrip(input)).toEqual(withoutIds(input));
    const body = unzipText(await exportDocx(input))["word/document.xml"]!;
    expect(withoutIds(await importDocx(buildDocx({ body: /<w:body>(.*)<w:sectPr>/s.exec(body)![1]!.replace("@Ann Lee", "nobody") })))).toEqual([{ type: "paragraph", content: [text("Hi nobody and "), { ...mention("u:2", null), marks: [bold] }, text("!")] }]);
    // Word allows 64 characters in a tag.
    expect(await roundTrip(doc(p(mention(long, "Zoe"))))).toEqual([{ type: "paragraph", content: [text("@Zoe")] }]);
  });
});

it("reads a note of more paragraphs than one call takes arguments", async () => {
  const count = 150_000;
  const file = buildDocx({ body: `<w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p>`, rels: { rIdF: ["footnotes", "footnotes.xml"] }, media: { "word/footnotes.xml": part("footnotes", `<w:footnote w:id="1">${"<w:p/>".repeat(count)}</w:footnote>`) } });
  expect((await importDocx(file)).blocks).toHaveLength(count + 2);
});

it.each<[string, () => Uint8Array]>([
  ["references to notes that refer to each other", () => buildDocx({ body: `<w:p>${Array.from({ length: 4_000 }, (_, i) => `<w:r><w:footnoteReference w:id="${i % 2_000}"/></w:r>`).join("")}</w:p>`, rels: { rIdF: ["footnotes", "footnotes.xml"] }, media: { "word/footnotes.xml": part("footnotes", Array.from({ length: 2_000 }, (_, i) => `<w:footnote w:id="${i}"><w:p><w:r><w:t>x</w:t><w:footnoteReference w:id="${(i + 1) % 2_000}"/></w:r></w:p></w:footnote>`).join("")) } })],
  ["many references to one header", () => buildDocx({ body: para("x"), rels: Object.fromEntries(Array.from({ length: 3_000 }, (_, i) => [`h${i}`, ["header", "header1.xml"] as const])), media: { "word/header1.xml": part("hdr", para("x").repeat(5_000)) } })],
  ["one header named in many spellings", () => buildDocx({ body: para("x"), rels: Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`h${i}`, ["header", [..."headerabcdef.xml"].map((char, bit) => ((i >> bit) & 1 ? char.toUpperCase() : char)).join("")] as const])), media: { "word/headerabcdef.xml": part("hdr", para("x").repeat(5_000)) } })],
  ["text boxes in text boxes", () => buildDocx({ body: `<w:p>${`<w:r><w:pict><w:txbxContent><w:p>`.repeat(45)}${run("deep")}${`</w:p></w:txbxContent></w:pict></w:r>`.repeat(45)}</w:p>`.repeat(150) })],
  ["deep equations", () => buildDocx({ namespaces: `${wordNamespaces} xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"`, body: `<w:p>${`<m:oMath>${"<m:f><m:num>".repeat(100)}<m:t>x+y</m:t>${"</m:num></m:f>".repeat(100)}</m:oMath>`.repeat(100)}</w:p>` })],
])("reads %s in bounded time", async (_name, build) => {
  const file = build();
  await importDocxWithReview(file);
  const { ms } = await timeFastestAsync(() => importDocxWithReview(file));
  expect(ms).toBeLessThan(timeBudgetMs());
});
