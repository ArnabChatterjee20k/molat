import { describe, expect, it } from "vitest";
import { strToU8, unzipSync, zipSync } from "fflate";
import { DocxImportError, importDocx } from "../src/index.ts";
import { timeBudgetMs, timeFastestAsync } from "../../../test-support/time-budget.ts";
import { buildDocx, entryCount, expandingDeflateBlock, pngBytes, sharedEntries, withoutIds, withZip64End, zipWithDeflatedEntry } from "./kit.ts";

// Styles the way Word 365 writes them: built-in ids, localized names, outline levels, and a numbered heading style.
const wordStyles = `
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="minorHAnsi"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:rPr><w:sz w:val="56"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:pPr><w:keepNext/><w:numPr><w:numId w:val="9"/></w:numPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="32"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="berschrift2"><w:name w:val="Überschrift 2"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="MyHeading"><w:name w:val="My Heading"/><w:basedOn w:val="berschrift2"/></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:rPr><w:i/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="IntenseQuote"><w:name w:val="Intense Quote"/><w:basedOn w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="HTMLPreformatted"><w:name w:val="HTML Preformatted"/><w:basedOn w:val="Normal"/><w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/></w:rPr></w:style>
<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/></w:style>
<w:style w:type="character" w:styleId="Strong"><w:name w:val="Strong"/><w:basedOn w:val="DefaultParagraphFont"/><w:rPr><w:b/><w:bCs/></w:rPr></w:style>
<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:basedOn w:val="DefaultParagraphFont"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>
<w:style w:type="character" w:styleId="HTMLCode"><w:name w:val="HTML Code"/><w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New"/></w:rPr></w:style>`;

const wordNumbering = `
<w:abstractNum w:abstractNumId="0" w15:restartNumberingAfterBreak="0" xmlns:w15="http://schemas.microsoft.com/office/word/2012/wordml">
  <w:nsid w:val="1A2B3C4D"/><w:multiLevelType w:val="hybridMultilevel"/>
  <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val=""/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr><w:rPr><w:rFonts w:ascii="Symbol" w:hAnsi="Symbol"/></w:rPr></w:lvl>
  <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="o"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl>
</w:abstractNum>
<w:abstractNum w:abstractNumId="1">
  <w:multiLevelType w:val="multilevel"/>
  <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>
  <w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr></w:lvl>
</w:abstractNum>
<w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1"/></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
<w:num w:numId="3"><w:abstractNumId w:val="0"/></w:num>
<w:num w:numId="9"><w:abstractNumId w:val="2"/></w:num>`;

const drawing = (relId: string, descr: string, cx: number, cy: number, frame: "inline" | "anchor" = "inline") => `
<w:r><w:rPr><w:noProof/></w:rPr><w:drawing><wp:${frame} distT="0" distB="0" distL="0" distR="0"${frame === "anchor" ? ' simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"' : ""}>
${frame === "anchor" ? '<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' : ""}
<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>${frame === "anchor" ? "<wp:wrapSquare wrapText=\"bothSides\"/>" : ""}
<wp:docPr id="1" name="Picture 1" descr="${descr}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>
<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="logo.png"/><pic:cNvPicPr/></pic:nvPicPr>
<pic:blipFill><a:blip r:embed="${relId}"><a:extLst><a:ext uri="{28A0092B-C50C-407E-A947-70E740481C1C}"/></a:extLst></a:blip><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:${frame}></w:drawing></w:r>`;

// A report saved by Word 365: rsids, proofing marks, bookmarks, split runs, tracked changes, fields, a table of contents,
// numbered headings, lists with continuation paragraphs, pictures, a checklist, a table, quotes and code.
const wordBody = `
<w:sdt><w:sdtPr><w:id w:val="-1"/><w:docPartObj><w:docPartGallery w:val="Table of Contents"/><w:docPartUnique/></w:docPartObj></w:sdtPr><w:sdtContent>
  <w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \\o "1-3" \\h \\z \\u </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Contents</w:t></w:r></w:p>
  <w:p><w:r><w:t>Overview</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>
</w:sdtContent></w:sdt>
<w:p w:rsidR="00A1" w:rsidRDefault="00A1"><w:pPr><w:pStyle w:val="Title"/></w:pPr><w:r><w:t>Annual</w:t></w:r><w:r w:rsidR="00B2"><w:t xml:space="preserve"> report</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:bookmarkStart w:id="0" w:name="_Toc1"/><w:r><w:t>Overview</w:t></w:r><w:bookmarkEnd w:id="0"/></w:p>
<w:p><w:pPr><w:pStyle w:val="MyHeading"/></w:pPr><w:r><w:t>Localized second level</w:t></w:r></w:p>
<w:p>
  <w:proofErr w:type="spellStart"/><w:r><w:t xml:space="preserve">Sales </w:t></w:r><w:proofErr w:type="spellEnd"/>
  <w:r><w:rPr><w:rStyle w:val="Strong"/></w:rPr><w:t>gr</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>ew</w:t></w:r>
  <w:r><w:rPr><w:rStyle w:val="Strong"/><w:b w:val="0"/></w:rPr><w:t xml:space="preserve"> not bold</w:t></w:r>
  <w:ins w:id="1" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:t xml:space="preserve"> inserted</w:t></w:r></w:ins>
  <w:del w:id="2" w:author="A" w:date="2026-01-01T00:00:00Z"><w:r><w:delText xml:space="preserve"> deleted</w:delText></w:r></w:del>
  <w:r><w:t xml:space="preserve"> see </w:t></w:r>
  <w:hyperlink r:id="rIdLink" w:history="1"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>site</w:t></w:r></w:hyperlink>
  <w:r><w:t xml:space="preserve"> or </w:t></w:r>
  <w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> HYPERLINK "https://example.org/field" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>
  <w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t>field link</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>
  <w:r><w:t xml:space="preserve">, page </w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>3</w:t></w:r></w:fldSimple>
  <w:r><w:t xml:space="preserve">, jump to </w:t></w:r><w:hyperlink w:anchor="_Toc1"><w:r><w:t>overview</w:t></w:r></w:hyperlink>
  <w:r><w:t>.</w:t></w:r><w:r><w:br w:type="page"/></w:r><w:r><w:lastRenderedPageBreak/><w:tab/><w:t>Tab</w:t><w:br/><w:t>break</w:t></w:r>
</w:p>
<w:p><w:r><w:rPr><w:i/><w:u w:val="single"/><w:strike/><w:highlight w:val="cyan"/><w:vertAlign w:val="superscript"/></w:rPr><w:t>styled</w:t></w:r><w:r><w:rPr><w:rStyle w:val="HTMLCode"/></w:rPr><w:t>code()</w:t></w:r><w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:b/></w:rPr><w:t>mono</w:t></w:r><w:r><w:rPr><w:shd w:val="clear" w:color="auto" w:fill="FFF2CC"/></w:rPr><w:t>shaded</w:t></w:r><w:r><w:sym w:font="Wingdings" w:char="0041"/></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Bullet one</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Sub bullet</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="1"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>Sub number</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:ind w:left="1440"/></w:pPr><w:r><w:t>More about sub number</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Bullet two with picture</w:t></w:r>${drawing("rIdImg", "", 952500, 476250)}</w:p>
<w:p><w:r><w:t>Between lists</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr></w:pPr>
  <w:sdt><w:sdtPr><w14:checkbox><w14:checked w14:val="1"/><w14:checkedState w14:val="2612" w14:font="MS Gothic"/><w14:uncheckedState w14:val="2610" w14:font="MS Gothic"/></w14:checkbox></w:sdtPr><w:sdtContent><w:r><w:t>☒</w:t></w:r></w:sdtContent></w:sdt><w:r><w:t xml:space="preserve"> Ship it</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr></w:pPr><w:r><w:t>☐ Write docs</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">Figure: </w:t></w:r>${drawing("rIdImg", "Company logo", 1905000, 952500, "anchor")}<w:r><w:t xml:space="preserve"> above.</w:t></w:r></w:p>
<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/></w:tblPr><w:tblGrid><w:gridCol w:w="4675"/><w:gridCol w:w="4675"/></w:tblGrid>
  <w:tr><w:tc><w:tcPr><w:tcW w:w="4675" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>Cell A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cell B</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
<w:p><w:pPr><w:pStyle w:val="Quote"/></w:pPr><w:r><w:t>To be</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="IntenseQuote"/></w:pPr><w:r><w:t>or not to be</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="HTMLPreformatted"/></w:pPr><w:r><w:t>for (;;) {</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="HTMLPreformatted"/></w:pPr><w:r><w:tab/><w:t>loop();</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="HTMLPreformatted"/></w:pPr><w:r><w:t>}</w:t></w:r></w:p>
<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="auto"/></w:pBdr></w:pPr></w:p>
<w:p><w:r><w:pict><v:rect id="_x0000_i1025" style="width:0;height:1.5pt" o:hralign="center" o:hrstd="t" o:hr="t" fillcolor="#a0a0a0" stroked="f"/></w:pict></w:r></w:p>
<mc:AlternateContent><mc:Choice Requires="w14"><w:p><w:r><w:t>new</w:t></w:r></w:p></mc:Choice><mc:Fallback><w:p><w:r><w:t>fallback</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>
<w:p/>
<w:sectPr w:rsidR="00A1"><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`;

describe("DOCX import: a realistic Word 365 document", () => {
  it("maps styles, lists, links, fields, pictures, tables, quotes and code", async () => {
    const uploads: { bytes: Uint8Array; mime: string }[] = [];
    const file = buildDocx({
      body: wordBody,
      styles: wordStyles,
      numbering: wordNumbering,
      rels: { rIdLink: ["hyperlink", "https://example.com/site", true], rIdImg: ["image", "media/image1.png"] },
      media: { "word/media/image1.png": pngBytes },
    });
    let reviewIds = 0;
    const result = await importDocx(file, {
      createReviewId: () => `r${++reviewIds}`,
      uploadImage: (bytes, mime) => {
        uploads.push({ bytes, mime });
        return "https://cdn.example.com/logo.png";
      },
    });
    const img = (alt: string | null, width: number, height: number) => ({ type: "image", attrs: { src: "https://cdn.example.com/logo.png", alt, width, height } });
    const para = (...content: unknown[]) => ({ type: "paragraph", content });
    const item = (...children: unknown[]) => ({ type: "list_item", children });

    expect(withoutIds(result)).toEqual([
      para({ text: "Contents" }),
      para({ text: "Overview" }),
      { type: "heading", attrs: { level: 1 }, content: [{ text: "Annual report" }] },
      // The style's numbering does not turn a heading into a list.
      { type: "heading", attrs: { level: 1 }, content: [{ text: "Overview" }] },
      { type: "heading", attrs: { level: 2 }, content: [{ text: "Localized second level" }] },
      para(
        { text: "Sales " },
        { text: "grew", marks: [{ type: "bold" }] },
        { text: " not bold" },
        // A deletion next to an insertion by the same author at the same time is one suggestion: a replacement.
        { text: " inserted", marks: [{ type: "insertion", attrs: { suggestion: "r1", author: { kind: "user", id: "A" } } }] },
        { text: " deleted", marks: [{ type: "deletion", attrs: { suggestion: "r1", author: { kind: "user", id: "A" } } }] },
        { text: " see " },
        { text: "site", marks: [{ type: "link", attrs: { href: "https://example.com/site" } }] },
        { text: " or " },
        { text: "field link", marks: [{ type: "link", attrs: { href: "https://example.org/field" } }] },
        { text: ", page 3, jump to " },
        { text: "overview", marks: [{ type: "link", attrs: { href: "#_Toc1" } }] },
        { text: ".\tTab" },
        { type: "hard_break" },
        { text: "break" },
      ),
      para(
        {
          text: "styled",
          marks: [{ type: "italic" }, { type: "underline" }, { type: "strike" }, { type: "highlight", attrs: { color: "cyan" } }, { type: "superscript" }],
        },
        { text: "code()mono", marks: [{ type: "code" }] },
        { text: "shaded", marks: [{ type: "highlight", attrs: { color: "#fff2cc" } }] },
        { text: "A" },
      ),
      {
        type: "bullet_list",
        children: [
          item(
            para({ text: "Bullet one" }),
            { type: "bullet_list", children: [item(para({ text: "Sub bullet" }))] },
            { type: "ordered_list", children: [item(para({ text: "Sub number" }), para({ text: "More about sub number" }))] },
          ),
          item(para({ text: "Bullet two with picture" }), img(null, 100, 50)),
        ],
      },
      para({ text: "Between lists" }),
      {
        type: "task_list",
        children: [
          { type: "task_item", attrs: { checked: true }, children: [para({ text: "Ship it" })] },
          { type: "task_item", attrs: { checked: false }, children: [para({ text: "Write docs" })] },
        ],
      },
      para({ text: "Figure: " }),
      img("Company logo", 200, 100),
      para({ text: " above." }),
      {
        type: "table",
        children: [
          { type: "table_column", attrs: { width: 312, header: false, align: null } },
          { type: "table_column", attrs: { width: 312, header: false, align: null } },
          {
            type: "table_row",
            attrs: { header: false },
            children: [
              { type: "table_cell", attrs: { column: "c0", colspan: 1, rowspan: 1 }, children: [para({ text: "Cell A" })] },
              { type: "table_cell", attrs: { column: "c1", colspan: 1, rowspan: 1 }, children: [para({ text: "Cell B" })] },
            ],
          },
        ],
      },
      { type: "blockquote", children: [para({ text: "To be" }), para({ text: "or not to be" })] },
      { type: "code_block", attrs: { language: null }, content: [{ text: "for (;;) {\n\tloop();\n}" }] },
      { type: "horizontal_rule" },
      { type: "horizontal_rule" },
      para({ text: "fallback" }),
      para(),
    ]);
    // One upload per picture file, even when the document shows it twice.
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.mime).toBe("image/png");
    expect(uploads[0]!.bytes).toEqual(pngBytes);
  });

  it("makes data URLs for pictures by default", async () => {
    const file = buildDocx({
      body: `<w:p>${drawing("rIdImg", "dot", 9525, 9525)}</w:p>`,
      rels: { rIdImg: ["image", "media/dot.png"] },
      media: { "word/media/dot.png": pngBytes },
    });
    const result = await importDocx(file);
    expect(result.blocks[0]?.attrs?.src).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
  });
});

describe("DOCX import: other writers", () => {
  it("reads a main part found through _rels/.rels, with unusual namespace prefixes", async () => {
    const namespaces =
      'xmlns:x="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:rel="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
    const file = buildDocx({
      mainPath: "word/document2.xml",
      rootName: "x",
      namespaces,
      body: `<x:p><x:pPr><x:pStyle x:val="Heading2"/></x:pPr><x:r><x:t>Exported elsewhere</x:t></x:r></x:p>
<x:p><x:hyperlink rel:id="rId9"><x:r><x:rPr><x:color x:val="1155CC"/><x:u x:val="single"/></x:rPr><x:t>docs</x:t></x:r></x:hyperlink></x:p>`,
      rels: { rId9: ["hyperlink", "https://docs.example.com", true] },
    });
    expect(withoutIds(await importDocx(file))).toEqual([
      // No styles part: the style id alone says it is a heading.
      { type: "heading", attrs: { level: 2 }, content: [{ text: "Exported elsewhere" }] },
      // Underline on a link is the link's look, not an underline mark.
      { type: "paragraph", content: [{ text: "docs", marks: [{ type: "link", attrs: { href: "https://docs.example.com" } }] }] },
    ]);
  });

  it("reads Strict OOXML namespaces", async () => {
    const file = buildDocx({
      namespaces: 'xmlns:w="http://purl.oclc.org/ooxml/wordprocessingml/main"',
      body: `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>strict</w:t></w:r></w:p>`,
    });
    expect(withoutIds(await importDocx(file))).toEqual([{ type: "paragraph", content: [{ text: "strict", marks: [{ type: "bold" }] }] }]);
  });

  it("reads LibreOffice-style quotations and preformatted text, and Google Docs checklist bullets", async () => {
    const styles = `<w:style w:type="paragraph" w:styleId="Quotations"><w:name w:val="Quotations"/></w:style>
<w:style w:type="paragraph" w:styleId="PreformattedText"><w:name w:val="Preformatted Text"/></w:style>`;
    const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="☐"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
    const file = buildDocx({
      styles,
      numbering,
      body: `<w:p><w:pPr><w:pStyle w:val="Quotations"/></w:pPr><w:r><w:t>quoted</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="PreformattedText"/></w:pPr><w:r><w:t>x = 1</w:t></w:r></w:p>
<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>todo</w:t></w:r></w:p>`,
    });
    expect(withoutIds(await importDocx(file))).toEqual([
      { type: "blockquote", children: [{ type: "paragraph", content: [{ text: "quoted" }] }] },
      { type: "code_block", attrs: { language: null }, content: [{ text: "x = 1" }] },
      { type: "task_list", children: [{ type: "task_item", attrs: { checked: false }, children: [{ type: "paragraph", content: [{ text: "todo" }] }] }] },
    ]);
  });

  it("opens a list at a skipped level with an empty parent item", async () => {
    const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
    const file = buildDocx({ numbering, body: `<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>deep</w:t></w:r></w:p>` });
    const empty = { type: "paragraph", content: [] };
    expect(withoutIds(await importDocx(file))).toEqual([
      { type: "ordered_list", children: [{ type: "list_item", children: [empty, { type: "ordered_list", children: [{ type: "list_item", children: [{ type: "paragraph", content: [{ text: "deep" }] }] }] }] }] },
    ]);
  });
});

describe("DOCX import errors", () => {
  it("rejects bytes that are not a zip", async () => {
    const error = await importDocx(strToU8("plain text")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DocxImportError);
    expect(error).toMatchObject({ code: "not_a_docx" });
  });

  it("rejects a zip with no document part", async () => {
    await expect(importDocx(zipSync({ "hello.txt": strToU8("hi") }))).rejects.toMatchObject({ code: "not_a_docx" });
  });

  it("rejects malformed XML with a fix", async () => {
    const file = buildDocx({ body: "<w:p><w:r><w:t>unclosed</w:r></w:p>" });
    await expect(importDocx(file)).rejects.toMatchObject({ code: "invalid_xml", fix: expect.stringContaining("re-save") });
  });

  it("does not expand entities declared in a DOCTYPE", async () => {
    const files = {
      "_rels/.rels": strToU8(
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
      ),
      "word/document.xml": strToU8(
        `<?xml version="1.0"?><!DOCTYPE d [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;">]><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&b;</w:t></w:r></w:p></w:body></w:document>`,
      ),
    };
    expect(withoutIds(await importDocx(zipSync(files)))).toEqual([{ type: "paragraph", content: [{ text: "&b;" }] }]);
  });
});

describe("DOCX import of untrusted or damaged files", () => {
  it("refuses packages that unpack past the size limit, counting only the parts it reads", async () => {
    const file = buildDocx({ body: `<w:p><w:r><w:t>hi</w:t></w:r></w:p>`, media: { "word/media/big.png": new Uint8Array(4096) } });
    await expect(importDocx(file, { maxUnpackedBytes: 2048 })).rejects.toMatchObject({ code: "too_large" });
    const withJunk = zipSync({ ...unzipSync(buildDocx({ body: `<w:p/>` })), "junk.bin": new Uint8Array(4096) });
    await expect(importDocx(withJunk, { maxUnpackedBytes: 2048 })).resolves.toBeDefined();
  });

  it("counts a stored entry by its real size, not the size it declares", async () => {
    const base = buildDocx({ body: `<w:p><w:r><w:t>hi</w:t></w:r></w:p>` });
    // One stored entry of 2 MiB that declares 0 bytes unpacked.
    await expect(importDocx(sharedEntries(base, 2 * 1024 * 1024, 0), { maxUnpackedBytes: 1024 * 1024 })).rejects.toMatchObject({ code: "too_large" });
    await expect(importDocx(sharedEntries(base, 1024, 0), { maxUnpackedBytes: 1024 * 1024 })).resolves.toBeDefined();
  });

  it("refuses stored entries that share one stretch of data", async () => {
    const base = buildDocx({ body: `<w:p><w:r><w:t>hi</w:t></w:r></w:p>` });
    await expect(importDocx(sharedEntries(base, 1024, 2), { maxUnpackedBytes: 1024 * 1024 })).rejects.toMatchObject({ code: "too_large" });
  });

  it("refuses a package whose central directory runs past the end of the file", async () => {
    const file = buildDocx({ body: `<w:p/>` });
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    let end = file.length - 22;
    while (view.getUint32(end, true) !== 0x06054b50) end--;
    view.setUint32(end + 16, file.length - 10, true);
    await expect(importDocx(file)).rejects.toMatchObject({ code: "not_a_docx" });
  });

  it("reads the directory of a Zip64 package for the same checks", async () => {
    const base = buildDocx({ body: `<w:p><w:r><w:t>hi</w:t></w:r></w:p>` });
    await expect(importDocx(withZip64End(sharedEntries(base, 1024, 2)))).rejects.toMatchObject({ code: "too_large" });
    expect(withoutIds(await importDocx(withZip64End(base)))).toEqual([{ type: "paragraph", content: [{ text: "hi" }] }]);
  });

  it("refuses, without inflating, entries that share one deflated stretch of data", async () => {
    const base = buildDocx({ body: `<w:p><w:r><w:t>hi</w:t></w:r></w:p>` });
    // 8 MiB of spaces deflate to a few KiB; 300 more directory records point at the same data.
    const file = sharedEntries(base, 8 * 1024 * 1024, 300, 9);
    // Warm up on the same input, so the timing measures the import rather than JIT start-up.
    await expect(importDocx(file)).rejects.toMatchObject({ code: "too_large" });
    const { ms } = await timeFastestAsync(() => expect(importDocx(file)).rejects.toMatchObject({ code: "too_large" }));
    expect(ms).toBeLessThan(timeBudgetMs());
    await expect(importDocx(base)).resolves.toBeDefined();
  });

  it("reads the directory a Zip64 locator points at, even behind a plain end record listing fewer entries", async () => {
    const base = buildDocx({ body: `<w:p><w:r><w:t>hi</w:t></w:r></w:p>` });
    const shared = sharedEntries(base, 8 * 1024 * 1024, 300, 9);
    const file = withZip64End(shared, entryCount(base) + 1);
    // Warm up on the same input, so the timing measures the import rather than JIT start-up.
    await expect(importDocx(file)).rejects.toMatchObject({ code: "too_large" });
    const { ms } = await timeFastestAsync(() => expect(importDocx(file)).rejects.toMatchObject({ code: "too_large" }));
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("finds the end record with 65 536 bytes after it, as far back as any zip reader looks", async () => {
    const shared = sharedEntries(buildDocx({ body: `<w:p/>` }), 8 * 1024 * 1024, 300, 9);
    const file = new Uint8Array(shared.length + 65536);
    file.set(shared);
    // Warm up on the same input, so the timing measures the import rather than JIT start-up.
    await expect(importDocx(file)).rejects.toMatchObject({ code: "too_large" });
    const { ms } = await timeFastestAsync(() => expect(importDocx(file)).rejects.toMatchObject({ code: "too_large" }));
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  it("stops inflating an entry as soon as it passes its declared size", async () => {
    // About 1 MB of deflate data that decodes to about 1 GB, declaring 1 byte.
    const file = zipWithDeflatedEntry(buildDocx({ body: `<w:p/>` }), "word/big.xml", expandingDeflateBlock(4 * 1024 * 1024), 1);
    expect(file.length).toBeGreaterThan(1_000_000);
    // Warm up on the same input, so the timing measures the import rather than JIT start-up.
    await expect(importDocx(file)).rejects.toMatchObject({ code: "not_a_docx" });
    const { ms } = await timeFastestAsync(() => expect(importDocx(file)).rejects.toMatchObject({ code: "not_a_docx" }));
    expect(ms).toBeLessThan(timeBudgetMs());
  });

  for (const name of ["constructor", "toString", "__proto__"]) {
    it(`treats a main part named ${name} as missing, not as a built-in`, async () => {
      const files = {
        "_rels/.rels": strToU8(
          `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${name}"/></Relationships>`,
        ),
      };
      await expect(importDocx(zipSync(files))).rejects.toMatchObject({ code: "not_a_docx" });
    });

    it(`skips a picture whose target is named ${name}`, async () => {
      const uploads: unknown[] = [];
      const file = buildDocx({
        body: `<w:p><w:r><w:t>text</w:t></w:r><w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="1" name="p"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
        rels: { rIdImg: ["image", `/${name}`] },
      });
      const result = await importDocx(file, { uploadImage: (bytes) => (uploads.push(bytes), "stored") });
      expect(uploads).toEqual([]);
      expect(withoutIds(result)).toEqual([{ type: "paragraph", content: [{ text: "text" }] }]);
    });
  }

  it("refuses a package with too many entries", async () => {
    const files: Record<string, Uint8Array> = { ...unzipSync(buildDocx({ body: `<w:p/>` })) };
    for (let i = 0; i <= 10_000; i++) files[`f${i}.bin`] = new Uint8Array(0);
    await expect(importDocx(zipSync(files))).rejects.toMatchObject({ code: "too_large" });
  });

  it("reports elements nested past the depth limit as invalid XML instead of overflowing the stack", async () => {
    const depth = 20_000;
    const file = buildDocx({ body: "<w:customXml>".repeat(depth) + "<w:p/>" + "</w:customXml>".repeat(depth) });
    await expect(importDocx(file)).rejects.toMatchObject({ code: "invalid_xml" });
  });

  it("keeps the text of a paragraph that also draws a VML rule", async () => {
    const file = buildDocx({ body: `<w:p><w:r><w:t>Before the line</w:t></w:r><w:r><w:pict><v:rect o:hr="t"/></w:pict></w:r></w:p>` });
    expect(withoutIds(await importDocx(file))).toEqual([{ type: "paragraph", content: [{ text: "Before the line" }] }, { type: "horizontal_rule" }]);
  });

  it("finds pictures whose relationship target is percent-encoded", async () => {
    const file = buildDocx({
      body: `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="1" name="p"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
      rels: { rIdImg: ["image", "media/my%20image.png"] },
      media: { "word/media/my image.png": pngBytes },
    });
    expect(withoutIds(await importDocx(file, { uploadImage: () => "stored" }))).toEqual([{ type: "image", attrs: { src: "stored", alt: null, width: 1, height: 1 } }]);
  });

  it("keeps only link targets the engine allows, and the text of the others", async () => {
    const file = buildDocx({
      body: `<w:p><w:hyperlink r:id="rJs"><w:r><w:t>a</w:t></w:r></w:hyperlink><w:fldSimple w:instr=' HYPERLINK " java\tscript:alert(1)" '><w:r><w:t>b</w:t></w:r></w:fldSimple><w:hyperlink r:id="rFile"><w:r><w:t>d</w:t></w:r></w:hyperlink><w:hyperlink r:id="rOk"><w:r><w:t>c</w:t></w:r></w:hyperlink></w:p>`,
      rels: { rJs: ["hyperlink", "JavaScript:alert(1)", true], rFile: ["hyperlink", "file:///C:/secret.docx", true], rOk: ["hyperlink", "mailto:a@example.com", true] },
    });
    expect(withoutIds(await importDocx(file))).toEqual([{ type: "paragraph", content: [{ text: "abd" }, { text: "c", marks: [{ type: "link", attrs: { href: "mailto:a@example.com" } }] }] }]);
  });

  it("keeps no network-path, file or encoded link targets, and still keeps https, mailto and in-document links", async () => {
    const refused = ["//host/share", "\\\\host\\share", "file:///x", "file&amp;colon;///x", "java&amp;#115;cript&amp;colon;alert(1)", "&amp;sol;/host/share"];
    const links = refused.map((_, i) => `<w:hyperlink r:id="rBad${i}"><w:r><w:t>${i}</w:t></w:r></w:hyperlink>`).join("");
    const file = buildDocx({
      body: `<w:p>${links}<w:hyperlink r:id="rWeb"><w:r><w:t>w</w:t></w:r></w:hyperlink><w:hyperlink r:id="rMail"><w:r><w:t>m</w:t></w:r></w:hyperlink><w:hyperlink w:anchor="_Toc1"><w:r><w:t>t</w:t></w:r></w:hyperlink></w:p>`,
      rels: {
        ...Object.fromEntries(refused.map((target, i) => [`rBad${i}`, ["hyperlink", target, true] as const])),
        rWeb: ["hyperlink", "https://example.com/a", true],
        rMail: ["hyperlink", "mailto:a@example.com", true],
      },
    });
    const link = (href: string) => [{ type: "link", attrs: { href } }];
    expect(withoutIds(await importDocx(file))).toEqual([
      {
        type: "paragraph",
        content: [{ text: "012345" }, { text: "w", marks: link("https://example.com/a") }, { text: "m", marks: link("mailto:a@example.com") }, { text: "t", marks: link("#_Toc1") }],
      },
    ]);
  });

  it("drops linked pictures whose target is a network path, a file or an encoded scheme, and keeps https and embedded ones", async () => {
    const refused = ["//host/share/a.png", "\\\\host\\share\\a.png", "file:///x.png", "file&amp;colon;///x.png", "java&amp;#115;cript&amp;colon;alert(1)"];
    const linked = (relId: string) =>
      `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="9525" cy="9525"/><wp:docPr id="1" name="p"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:link="${relId}"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
    const vml = (relId: string) => `<w:p><w:r><w:pict><v:shape><v:imagedata r:id="${relId}"/></v:shape></w:pict></w:r></w:p>`;
    const file = buildDocx({
      body: [...refused.map((_, i) => linked(`rBad${i}`) + vml(`rBad${i}`)), linked("rWeb"), drawing("rEmbed", "", 9525, 9525).replace(/^/, "<w:p>") + "</w:p>"].join(""),
      rels: {
        ...Object.fromEntries(refused.map((target, i) => [`rBad${i}`, ["image", target, true] as const])),
        rWeb: ["image", "https://example.com/a.png", true],
        rEmbed: ["image", "media/image1.png"],
      },
      media: { "word/media/image1.png": pngBytes },
    });
    const images = (await importDocx(file, { uploadImage: () => "stored" })).blocks.filter((block) => block.type === "image").map((block) => block.attrs?.src);
    expect(images).toEqual(["https://example.com/a.png", "stored"]);
  });

  it("reads a malformed list level as level 0", async () => {
    const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
    const file = buildDocx({ numbering, body: `<w:p><w:pPr><w:numPr><w:ilvl w:val="x"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>item</w:t></w:r></w:p>` });
    expect(withoutIds(await importDocx(file))).toEqual([{ type: "bullet_list", children: [{ type: "list_item", children: [{ type: "paragraph", content: [{ text: "item" }] }] }] }]);
  });

  it("does not lose the rest of the document to a field that is never separated", async () => {
    const file = buildDocx({
      body: `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGE </w:instrText></w:r></w:p><w:p><w:r><w:t>still here</w:t></w:r></w:p>`,
    });
    expect(withoutIds(await importDocx(file))).toEqual([{ type: "paragraph", content: [] }, { type: "paragraph", content: [{ text: "still here" }] }]);
  });
});
