// Callouts, and where a picture stands and what its caption is, through Word and EPUB files.
import { strFromU8, unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { calloutTones, createEditor, withSuggestionsResolved, type Block, type CalloutTone, type Editor } from "@molat/engine";
import { exportDocx, exportEpub, importDocx } from "../src/index.ts";
import { parseXml, textOf } from "../src/xml.ts";
import { bold, buildDocx, codeBlock, doc, h, image, li, link, ol, p, pngBytes, pngDataUrl, quote, text, ul, unzipText, withoutIds } from "./kit.ts";
import { resolvedInWord, trackedChangeProblems } from "./word-review.ts";

let count = 0;
const callout = (tone: CalloutTone, ...children: Block[]): Block => ({ id: `callout${++count}`, type: "callout", attrs: { tone }, children });
const figure = (attrs: Record<string, string>): Block => {
  const block = image(pngDataUrl, null, 10, 10);
  return { ...block, attrs: { ...block.attrs, ...attrs } };
};
const cell = (...children: Block[]): Block => ({ id: `cell${++count}`, type: "table_cell", children });
const table = (caption?: string): Block => ({
  id: `table${++count}`,
  type: "table",
  children: [...(caption ? [{ id: `caption${++count}`, type: "table_caption", content: [text(caption)] }] : []), { id: `row${++count}`, type: "table_row", children: [cell(p(text("cell")))] }],
});
const author = { kind: "user", id: "ann" } as const;
const outline = (blocks: readonly Block[]): unknown[] => blocks.map((block) => {
  const words = (block.content ?? []).map((inline) => ("text" in inline ? inline.text : "")).join("");
  return block.children ? [block.type, ...outline(block.children)] : block.type === "image" ? `image: ${String(block.attrs?.caption ?? "")}` : words;
});
const through = async (...blocks: Block[]) => (await importDocx(await exportDocx(doc(...blocks)))).blocks;
const expectKept = async (...blocks: Block[]) => expect(withoutIds({ blocks: await through(...blocks) })).toEqual(withoutIds({ blocks }));
const documentOf = async (...blocks: Block[]) => unzipText(await exportDocx(doc(...blocks)))["word/document.xml"]!;

describe("callouts in Word", () => {
  it("keeps each tone, and names it in words above the blocks, beside a border in its color", async () => {
    for (const [tone, words] of Object.entries(calloutTones) as [CalloutTone, string][]) {
      await expectKept(p(text("before")), callout(tone, p(text("inside")), p(text("more"))), p(text("after")));
      const xml = await documentOf(callout(tone, p(text("inside"))));
      expect(textOf(parseXml(xml))).toBe(`${words}inside`);
      expect(xml.match(/<w:left w:val="single" w:sz="18" w:space="8" w:color="(?!BFBFBF)[0-9A-F]{6}"\/>/g)).toHaveLength(2);
    }
  });

  it("keeps what is in one, and where one is", async () => {
    await expectKept(callout("tip", h(2, text("Title")), ul(li(p(text("a")), p(text("b")), ul(li(p(text("c")))))), codeBlock("x = 1", "py"), figure({ caption: "Seen", align: "right" }), quote(p(text("said")), callout("note", p(text("deep"))), p(text("again"))), p(text("end"))));
    await expectKept(ol(li(p(text("item")), callout("warning", p(text("in it")), ul(li(p(text("x"))))), p(text("still in it"))), li(p(text("next")), ul(li(p(text("low")), callout("tip", p(text("lower"))))))), callout("caution", p()), callout("caution", p(text("Caution"))), quote(callout("tip", p(text("quoted")))));
    // A table keeps its place; how its columns are read isn't about callouts.
    expect(outline(await through(callout("note", table("T"), p())))).toEqual([["callout", ["table", "T", "", ["table_row", ["table_cell", "cell"]]], ""]]);
  });

  it("gives the same file when it is written again", async () => {
    const first = await exportDocx(doc(callout("tip", p(text("a")), figure({ caption: "C", align: "center" })), p(text("b"))));
    expect(await exportDocx(await importDocx(first))).toEqual(first);
  });

  it("reads one without a tone as a note, and keeps a first line that was changed in Word", async () => {
    const [plain] = await through({ id: "c", type: "callout", attrs: { tone: "from-a-newer-version" }, children: [p(text("x"))] });
    expect(plain).toMatchObject({ type: "callout", attrs: { tone: "note" }, children: [{ content: [{ text: "x" }] }] });
    const control = (tag: string, ...lines: string[]) => `<w:sdt><w:sdtPr><w:tag w:val="${tag}"/></w:sdtPr><w:sdtContent>${lines.map((line) => `<w:p><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="176F31"/></w:pBdr></w:pPr><w:r><w:t>${line}</w:t></w:r></w:p>`).join("")}</w:sdtContent></w:sdt>`;
    const read = await importDocx(buildDocx({ body: control("molat:callout:tip", "Read this first", "x") + control("molat:callout:tip", "Tip") + control("molat:callout:tip") + control("molat:callout:constructor", "Note", "y") + control("molat:callouts", "Note", "z") }));
    expect(outline(read.blocks)).toEqual([["callout", "Read this first", "x"], ["callout", ""], ["callout", "y"], "Note", "z"]);
    expect(read.blocks.slice(0, 3).map((block) => block.attrs)).toEqual([{ tone: "tip" }, { tone: "tip" }, { tone: "note" }]);
  });

  it("tracks one that is new, removed or moved as a whole", async () => {
    const suggested = (kind: string, id: string, more = {}) => ({ suggestion: { kind, suggestion: id, author, ...more } }) as Partial<Block>;
    const input = doc(
      p(text("start")),
      { ...callout("tip", p(text("new")), figure({ caption: "C1" })), ...suggested("insert", "s1") },
      p(text("one")),
      { ...callout("note", p(text("gone"))), ...suggested("remove", "s2") },
      { id: "place", type: "paragraph", content: [], ...suggested("remove", "s3", { moved: "moved" }) },
      p(text("two")),
      { ...callout("warning", p(text("moved"))), id: "moved", ...suggested("move", "s3", { from: "place" }) },
      p(text("end")),
    );
    const file = await exportDocx(input, { suggestionsAs: "markup" });
    expect(trackedChangeProblems(file)).toEqual([]);
    const linesIn = async (isAccepting: boolean) => outline((await importDocx(resolvedInWord(file, isAccepting))).blocks);
    expect(await linesIn(true)).toEqual(["start", ["callout", "new", "image: C1"], "one", "two", ["callout", "moved"], "end"]);
    expect(await linesIn(false)).toEqual(["start", "one", ["callout", "gone"], ["callout", "moved"], "two", "end"]);
    const back = (await importDocx(file)).blocks.filter((block) => block.type === "callout");
    expect(back.map((block) => [block.attrs!.tone, block.suggestion?.kind, block.children!.some((child) => child.suggestion)])).toEqual([["tip", "insert", false], ["note", "remove", false], ["warning", "move", false]]);
  });

  it("leaves no tone line behind when all that is in a callout goes", async () => {
    const suggested = (kind: string, more = {}) => ({ suggestion: { kind, suggestion: "s", author, ...more } }) as Partial<Block>;
    const place = { id: "place", type: "paragraph", content: [], ...suggested("remove", { moved: "b" }) } as Block;
    const moved: Block = { ...p(text("b")), id: "b", ...suggested("move", { from: "place" }) };
    const linesIn = async (blocks: Block[]) => {
      const file = await exportDocx(doc(p(text("a")), ...blocks, p(text("c"))), { suggestionsAs: "markup" });
      expect(trackedChangeProblems(file)).toEqual([]);
      return Promise.all([true, false].map(async (isAccepting) => outline((await importDocx(resolvedInWord(file, isAccepting))).blocks)));
    };
    const [kept, plain] = [["a", ["callout", "b"], "c"], ["a", "b", "c"]];
    expect(await linesIn([place, { ...callout("note", moved), ...suggested("insert", { holdsKept: true }) }])).toEqual([kept, plain]);
    expect(await linesIn([callout("tip", place), moved])).toEqual([plain, kept]);
    expect(await linesIn([callout("tip", { ...p(text("b")), ...suggested("remove") })])).toEqual([["a", "c"], kept]);
    expect(await linesIn([callout("tip", ul(li({ ...p(text("b")), ...suggested("insert") })))])).toEqual([["a", ["callout", ["bullet_list", ["list_item", "b"]]], "c"], ["a", "c"]]);
    // Something in it stays, so its tone does.
    expect(await linesIn([callout("tip", p(text("b")), { ...p(text("x")), ...suggested("insert") })])).toEqual([["a", ["callout", "b", "x"], "c"], kept]);
  });

  it("leaves no callout behind when one is deleted in suggestion mode, as in the editor", async () => {
    const [a, b, c, d] = ["aa", "bb", "cc", "dd"].map((words) => p(text(words))) as [Block, Block, Block, Block];
    const outer = (...children: Block[]): Block => ({ ...callout("note", ...children), id: "outer" });
    const select = (editor: Editor, start: number, end: number) => {
      editor.apply({ ops: [], actor: author, selectionAfter: { kind: "text", anchor: { blockId: a.id, offset: start }, head: { blockId: b.id, offset: end } } });
      editor.run("deleteSelection", {});
    };
    const remove = (editor: Editor) => editor.apply({ ops: [{ type: "remove_block", blockId: "outer" }], actor: author });
    const cases: [Block[], (editor: Editor) => void, unknown[]][] = [
      [[a, outer(b), d], (editor) => select(editor, 0, 2), ["", "dd"]],
      [[a, outer(b), d], (editor) => select(editor, 1, 1), ["ab", "dd"]],
      [[a, outer(b), d], (editor) => select(editor, 0, 1), ["b", "dd"]],
      [[a, outer(b, callout("tip", c)), d], remove, ["aa", "dd"]],
      [[a, quote(outer(callout("tip", c))), d], remove, ["aa", "dd"]],
    ];
    for (const [blocks, change, accepted] of cases) {
      const editor = createEditor({ doc: doc(...blocks), actor: author });
      editor.run("setSuggesting", { on: true });
      change(editor);
      expect(outline(withSuggestionsResolved(editor.doc, "accepted").blocks)).toEqual(accepted);
      const file = await exportDocx(editor.doc, { suggestionsAs: "markup" });
      expect(trackedChangeProblems(file)).toEqual([]);
      expect(outline((await importDocx(resolvedInWord(file, true))).blocks)).toEqual(accepted);
      expect(outline((await importDocx(resolvedInWord(file, false))).blocks)).toEqual(outline(blocks));
    }
  });

  it("joins no text with the line that names the tone", async () => {
    const joining: Block = { ...p(text("first")), suggestion: { kind: "join", suggestion: "s", author } };
    const file = await exportDocx(doc(p(text("start")), callout("tip", joining, p(text("second")))), { suggestionsAs: "markup" });
    expect(outline((await importDocx(resolvedInWord(file, true))).blocks)).toEqual(["start", ["callout", "first", "second"]]);
  });
});

describe("where a picture stands and its caption in Word", () => {
  it("keeps both, also in lists, quotes and cells", async () => {
    for (const align of ["left", "center", "right"]) await expectKept(figure({ align }), figure({ align, caption: "Seen from above" }), p(text("after")));
    await expectKept(ul(li(p(text("item")), figure({ caption: "In a list", align: "center" }), p(text("on")))), quote(figure({ caption: "In a quote", align: "right" }), p(text("on"))));
    const [read] = await through({ ...table(), children: [{ id: "r", type: "table_row", children: [cell(figure({ caption: "In a cell", align: "right" }))] }] });
    expect(read!.children!.at(-1)!.children![0]!.children).toMatchObject([{ type: "image", attrs: { caption: "In a cell", align: "right" } }]);
  });

  it("tells the caption of a picture from that of the table after it", async () => {
    const captionsOf = async (...blocks: Block[]) => outline(await through(...blocks)).map((line) => (Array.isArray(line) ? line.slice(0, 2) : line));
    expect(await captionsOf(figure({ caption: "C" }), table())).toEqual(["image: C", ["table", ""], ""]);
    expect(await captionsOf(figure({}), table("T"))).toEqual(["image: ", ["table", "T"], ""]);
    expect(await captionsOf(figure({ caption: "C" }), table("T"))).toEqual(["image: C", ["table", "T"], ""]);
  });

  it("leaves the caption of a picture that can't be written as text, not as the caption of the one before it", async () => {
    expect(outline(await through(figure({}), figure({ src: "javascript:alert(1)", caption: "C" }), p(text("after"))))).toEqual(["image: ", "Image", "C", "after"]);
  });

  const picture = (frame = '<wp:inline>§</wp:inline>') => `<w:r><w:drawing>${frame.replace("§", '<wp:extent cx="95250" cy="95250"/><wp:docPr id="1" name="Picture 1"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rId9"/></pic:blipFill></pic:pic></a:graphicData></a:graphic>')}</w:drawing></w:r>`;
  // As Word in German writes them: the style's id is translated, its name is not.
  const styles = '<w:style w:type="paragraph" w:styleId="Beschriftung"><w:name w:val="caption"/></w:style><w:style w:type="paragraph" w:styleId="Abbildung"><w:name w:val="Abbildung"/><w:pPr><w:keepNext/><w:jc w:val="center"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Tabellentitel"><w:name w:val="Tabellentitel"/><w:basedOn w:val="Beschriftung"/><w:pPr><w:keepNext/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="Links"><w:name w:val="Links"/><w:basedOn w:val="Abbildung"/><w:pPr><w:jc w:val="left"/></w:pPr></w:style>';
  const caption = (words: string, props = "") => `<w:p><w:pPr><w:pStyle w:val="Beschriftung"/>${props}</w:pPr><w:r><w:t xml:space="preserve">Figure </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> SEQ Figure \\* ARABIC </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:rPr><w:noProof/></w:rPr><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>${words}</w:p>`;
  const run = (words: string, props = "") => `<w:r>${props}<w:t xml:space="preserve">${words}</w:t></w:r>`;
  const paragraph = (props: string, content = picture()) => `<w:p><w:pPr>${props}</w:pPr>${content}</w:p>`;
  const read = async (body: string) => (await importDocx(buildDocx({ body, styles, rels: { rId9: ["image", "media/a.png"], rId8: ["hyperlink", "https://a.b/", true] }, media: { "word/media/a.png": pngBytes } }))).blocks;
  const tbl = "<w:tbl><w:tblGrid><w:gridCol w:w=\"900\"/></w:tblGrid><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>";

  it("reads the caption Word puts under a picture, with its number", async () => {
    const blocks = await read(paragraph('<w:keepNext/><w:jc w:val="center"/>') + '<w:bookmarkStart w:id="0" w:name="_Ref1"/>' + caption(run(": The ") + run("roof", "<w:rPr><w:i/></w:rPr>")) + '<w:bookmarkEnd w:id="0"/><w:p><w:r><w:t>after</w:t></w:r></w:p>');
    expect(outline(blocks)).toEqual(["image: Figure 1: The roof", "after"]);
    expect(blocks[0]!.attrs!.align).toBe("center");
  });

  it("gives a caption between a picture and a table to the one Word keeps it with", async () => {
    const shown = async (body: string) => outline(await read(body)).map((line) => (Array.isArray(line) ? line.slice(0, 2) : line));
    expect(await shown(paragraph("<w:keepNext/>") + caption("") + tbl)).toEqual(["image: Figure 1", ["table", ""]]);
    expect(await shown(paragraph("") + caption("", "<w:keepNext/>") + tbl)).toEqual(["image: ", ["table", "Figure 1"]]);
    expect(await shown(paragraph("") + caption("") + tbl)).toEqual(["image: ", ["table", "Figure 1"]]);
  });

  it("keeps a caption that stands above something as a paragraph there, not as the caption of the picture before it", async () => {
    const [one, two] = [caption(run(": one"), "<w:keepNext/>"), caption(run(": two"), "<w:keepNext/>")];
    expect(outline(await read(one + paragraph("") + two + paragraph("")))).toEqual(["Figure 1: one", "image: ", "Figure 1: two", "image: "]);
    expect(outline(await read(paragraph("") + one + "<w:p><w:r><w:t>x = 1</w:t></w:r></w:p>"))).toEqual(["image: ", "Figure 1: one", "x = 1"]);
    // Without that, a caption before the first picture tells that they stand above.
    const plain = caption("");
    expect(outline(await read(plain + paragraph("") + plain + paragraph("") + plain + paragraph("")))).toEqual(["Figure 1", "image: ", "Figure 1", "image: ", "Figure 1", "image: "]);
    expect(outline(await read(paragraph("") + plain + paragraph("") + plain))).toEqual(["image: Figure 1", "image: Figure 1"]);
    // One that stays a paragraph doesn't keep the next pictures from their captions.
    const below = (words: string) => paragraph("<w:keepNext/>") + caption(run(words));
    expect(outline(await read(below(": one") + caption(" ") + below(": two") + below(": three")))).toEqual(["image: Figure 1: one", "Figure 1", "image: Figure 1: two", "image: Figure 1: three"]);
    // Said by the caption's style.
    const styled = one.replace("<w:keepNext/>", "").replace('"Beschriftung"', '"Tabellentitel"');
    expect(outline(await read(paragraph("<w:keepNext/>") + styled + paragraph("")))).toEqual(["image: ", "Figure 1: one", "image: "]);
    expect(outline(await read(paragraph("<w:keepNext/>") + styled + tbl)).map((line) => (Array.isArray(line) ? line.slice(0, 2) : line))).toEqual(["image: ", ["table", "Figure 1: one"]]);
  });

  it("keeps a caption as a paragraph when text of it would be lost, or another picture has it", async () => {
    const linked = '<w:hyperlink r:id="rId8"><w:r><w:t> source</w:t></w:r></w:hyperlink>';
    expect(outline(await read(paragraph("") + caption(linked)))).toEqual(["image: ", "Figure 1 source"]);
    const tracked = '<w:ins w:id="5" w:author="Ann" w:date="2026-01-01T00:00:00Z"><w:r><w:t> new</w:t></w:r></w:ins>';
    expect(outline(await read(paragraph("") + caption(tracked)))).toEqual(["image: ", "Figure 1 new"]);
    expect(outline(await read(paragraph("") + caption(" ") + caption(run(" again"))))).toEqual(["image: Figure 1", "Figure 1 again"]);
    expect(outline(await read(caption("") + paragraph("")))).toEqual(["Figure 1", "image: "]);
  });

  it("reads where a picture stands from its paragraph, its style, or its own place beside the text", async () => {
    const alignIn = async (body: string) => (await read(body)).map((block) => block.attrs?.align);
    const beside = (place: string) => picture(`<wp:anchor behindDoc="0"><wp:positionH relativeFrom="column">${place}</wp:positionH>§</wp:anchor>`);
    expect(await alignIn(["left", "right", "end", "start", "both", "center"].map((value) => paragraph(`<w:jc w:val="${value}"/>`)).join(""))).toEqual(["left", "right", "right", undefined, undefined, "center"]);
    expect(await alignIn(["Abbildung", "Links"].map((style) => paragraph(`<w:pStyle w:val="${style}"/>`)).join(""))).toEqual(["center", undefined]);
    expect(await alignIn(paragraph('<w:jc w:val="center"/>', beside("<wp:align>right</wp:align>")) + paragraph('<w:jc w:val="center"/>', beside("<wp:posOffset>12</wp:posOffset>")))).toEqual(["right", undefined]);
  });
});

describe("callouts and captions in an e-book", () => {
  const bookOf = async (...blocks: Block[]) => strFromU8(unzipSync(await exportEpub(doc(...blocks)))["EPUB/chapter-1.xhtml"]!);

  it("writes a callout as a box with its tone in words", async () => {
    const page = await bookOf(callout("warning", p(text("Hot", bold)), ul(li(p(text("very"))))), quote(callout("tip", p(text("x")))));
    expect(page).toContain('<div class="callout warning" role="note"><p><strong>Warning</strong></p><p><strong>Hot</strong></p><ul><li><p>very</p></li></ul></div>');
    expect(page).toContain('<blockquote><div class="callout tip" role="note"><p><strong>Tip</strong></p><p>x</p></div></blockquote>');
  });

  it("writes a picture where it was put, with its caption as a figure's", async () => {
    const page = await bookOf(figure({ align: "right", caption: "A < B" }), figure({ align: "center" }), figure({ src: "https://a.b/x.png", alt: "Roof", caption: "C" }), p(text("see", link("https://a.b/"))));
    expect(page).toMatch(/<figure style="text-align: right"><img [^>]*\/><figcaption>A &lt; B<\/figcaption><\/figure><p style="text-align: center"><img [^>]*\/><\/p>/);
    expect(page).toContain('<figure><a href="https://a.b/x.png">Roof</a><figcaption>C</figcaption></figure>');
  });
});
