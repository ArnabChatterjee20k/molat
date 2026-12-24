import type { Block, Doc, Inline } from "@molat/engine";
import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import { exportPptx } from "../src/index.ts";
import { parseXml, type XmlElement } from "../src/xml.ts";
import { bold, code, doc, h, hardBreak, highlight, hr, image, italic, li, link, p, pngBytes, pngDataUrl, strike, sub, sup, text, ul, underline, unzipText } from "./kit.ts";

const notes = (...children: Block[]): Block => ({ id: `n${Math.random()}`, type: "notes", children });
const item = (...children: Block[]): Block => ({ id: `i${Math.random()}`, type: "list_item", children });
const list = (type: string, items: Block[], attrs?: Block["attrs"]): Block => ({ id: `l${Math.random()}`, type, children: items, ...(attrs ? { attrs } : {}) });

/** Every element, depth first, without recursion. */
function elements(root: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const element = stack.pop()!;
    out.push(element);
    for (let i = element.children.length - 1; i >= 0; i--) {
      const child = element.children[i]!;
      if (typeof child !== "string") stack.push(child);
    }
  }
  return out;
}

/** The text of each paragraph (a:p) in a part, with a:br as "\n". */
function paragraphs(xml: string): string[] {
  return elements(parseXml(xml))
    .filter((element) => element.name === "a:p")
    .map((paragraph) =>
      elements(paragraph)
        .map((element) => (element.name === "a:t" ? element.children.join("") : element.name === "a:br" ? "\n" : ""))
        .join(""),
    );
}

const slidePart = (parts: Record<string, string>, n: number) => parts[`ppt/slides/slide${n}.xml`]!;

/** `levels` lists and quotes nested around one paragraph, "deep". */
function nestedBlock(levels: number): Block {
  let nested: Block = p(text("deep"));
  for (let i = 0; i < levels; i++) {
    nested = i % 2 === 0 ? list("bullet_list", [item(p(text("x")), nested)]) : { id: `q${i}`, type: "blockquote", children: [nested] };
  }
  return nested;
}

describe("PPTX export", () => {
  it("writes one slide per H1 and rule, in order, with every part the package names", async () => {
    const file = await exportPptx(doc(h(1, text("Intro")), p(text("Hello")), h(1, text("Plan")), p(text("Step one")), hr(), p(text("Questions?"))));
    const zip = unzipSync(file);
    const names = Object.keys(zip);
    expect(names[0]).toBe("[Content_Types].xml");
    const parts = unzipText(file);
    expect(paragraphs(slidePart(parts, 1))).toEqual(["Intro", "Hello"]);
    expect(paragraphs(slidePart(parts, 2))).toEqual(["Plan", "Step one"]);
    expect(paragraphs(slidePart(parts, 3))).toEqual(["Questions?"]);
    expect(parts["ppt/slides/slide4.xml"]).toBeUndefined();
    const presentation = parseXml(parts["ppt/presentation.xml"]!);
    expect(elements(presentation).filter((e) => e.name === "p:sldId").map((e) => e.attrs.id)).toEqual(["256", "257", "258"]);

    // Every part is well-formed XML, has a content type, and every internal relationship points at a part.
    const contentTypes = parts["[Content_Types].xml"]!;
    for (const name of names) {
      if (/\.(xml|rels)$/.test(name)) expect(() => parseXml(parts[name]!), name).not.toThrow();
      const extension = name.split(".").pop()!;
      const typed = contentTypes.includes(`PartName="/${name}"`) || contentTypes.includes(`Extension="${extension}"`);
      expect(typed, name).toBe(true);
    }
    for (const [name, xml] of Object.entries(parts)) {
      if (!name.endsWith(".rels")) continue;
      const base = name.replace(/_rels\/[^/]*\.rels$/, "");
      for (const rel of elements(parseXml(xml)).filter((e) => e.name.endsWith("Relationship"))) {
        if (rel.attrs.TargetMode === "External") continue;
        const target = new URL(rel.attrs.Target!, `file:///${base}`).pathname.slice(1);
        expect(zip[target], `${name} → ${rel.attrs.Target}`).toBeDefined();
      }
    }
  });

  it("splits a document with one title at its sections when no level, or no usable one, is given", async () => {
    const sections = doc(h(1, text("T")), h(2, text("A")), h(2, text("B")));
    for (const [options, count] of [[{}, 3], [{ headingLevel: 9 }, 3], [{ headingLevel: 1 }, 1]] as const) {
      expect(Object.keys(unzipText(await exportPptx(sections, options))).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))).toHaveLength(count);
    }
  });

  it("splits at H2 too with headingLevel 2", async () => {
    const parts = unzipText(await exportPptx(doc(h(1, text("A")), h(2, text("B")), p(text("b"))), { headingLevel: 2 }));
    expect(paragraphs(slidePart(parts, 2))).toEqual(["B", "b"]);
  });

  it("writes a callout as its tone in words above its blocks", async () => {
    const callout: Block = { id: "c", type: "callout", attrs: { tone: "caution" }, children: [p(text("Hot")), ul(li(p(text("very"))))] };
    const slide = slidePart(unzipText(await exportPptx(doc(callout, p(text("after"))))), 1);
    expect(paragraphs(slide)).toEqual(["Caution", "Hot", "very", "after"]);
    expect(slide).toMatch(/<a:rPr[^>]* b="1"[^>]*\/?>(?:(?!<a:t>).)*<a:t>Caution<\/a:t>/s);
  });

  it("writes TeX that can't be drawn as code", async () => {
    const math: Inline = { type: "math", attrs: { tex: "\\foo^2" }, marks: [bold] };
    const slide = slidePart(unzipText(await exportPptx(doc(p(text("so "), math), { id: "m", type: "math_block", attrs: { tex: "\\foo a < b" } }))), 1);
    expect(paragraphs(slide)).toEqual(["so \\foo^2", "\\foo a < b"]);
    for (const tex of ["\\foo^2", "\\foo a &lt; b"]) expect(slide.slice(0, slide.indexOf(`<a:t>${tex}</a:t>`)).split("<a:r>").pop()).toContain("Consolas");
  });

  it("writes a toggle open, its title in bold and the rest set in", async () => {
    const toggle: Block = { id: "t", type: "toggle", children: [p(text("Title")), p(text("Hidden")), ul(li(p(text("listed"))))] };
    const slide = slidePart(unzipText(await exportPptx(doc(toggle, p(text("after"))))), 1);
    expect(paragraphs(slide)).toEqual(["Title", "Hidden", "listed", "after"]);
    expect(slide).toMatch(/<a:rPr[^>]* b="1"[^>]*\/?>(?:(?!<a:t>).)*<a:t>Title<\/a:t>/s);
    const indents = slide.split("<a:p>").slice(1).map((paragraph) => /marL="(\d+)"/.exec(paragraph)?.[1] ?? "0");
    expect(Number(indents.at(-3))).toBeGreaterThan(Number(indents.at(-4)));
  });

  it("writes the text of one column after the other", async () => {
    const columns: Block = { id: "l", type: "column_layout", children: [{ id: "c1", type: "layout_column", children: [p(text("left")), ul(li(p(text("listed"))))] }, { id: "c2", type: "layout_column", children: [p(text("right"))] }] };
    expect(paragraphs(slidePart(unzipText(await exportPptx(doc(columns, p(text("after"))))), 1))).toEqual(["left", "listed", "right", "after"]);
  });

  it("puts the heading in the title placeholder", async () => {
    const slide = slidePart(unzipText(await exportPptx(doc(h(1, text("Title"), text(" here", bold)), p(text("x"))))), 1);
    const title = elements(parseXml(slide)).find((e) => e.name === "p:ph");
    expect(title?.attrs.type).toBe("title");
    expect(slide).toMatch(/<p:ph type="title"\/>.*<a:t>Title<\/a:t>.*<a:rPr[^>]* b="1"[^>]*\/><a:t> here<\/a:t>/s);
  });

  it("writes marks as run properties", async () => {
    const slide = slidePart(
      unzipText(
        await exportPptx(doc(p(text("b", bold), text("i", italic), text("u", underline), text("s", strike), text("c", code), text("^", sup), text("_", sub), text("hl", highlight("#ff0")), text("n", highlight("green"))))),
      ),
      1,
    );
    const runs = elements(parseXml(slide)).filter((e) => e.name === "a:r");
    const props = (t: string) => runs.find((r) => elements(r).some((e) => e.name === "a:t" && e.children.join("") === t))!;
    const attrs = (t: string) => elements(props(t)).find((e) => e.name === "a:rPr")!.attrs;
    expect(attrs("b").b).toBe("1");
    expect(attrs("i").i).toBe("1");
    expect(attrs("u").u).toBe("sng");
    expect(attrs("s").strike).toBe("sngStrike");
    expect(attrs("^").baseline).toBe("30000");
    expect(attrs("_").baseline).toBe("-25000");
    expect(elements(props("c")).find((e) => e.name === "a:latin")?.attrs.typeface).toBe("Consolas");
    expect(elements(props("hl")).find((e) => e.name === "a:srgbClr")?.attrs.val).toBe("FFFF00");
    expect(elements(props("n")).find((e) => e.name === "a:srgbClr")?.attrs.val).toBe("00FF00");
  });

  it("links through the slide's relationships, and writes unsafe or in-page links as plain text", async () => {
    const file = await exportPptx(doc(p(text("ok", link("https://example.com/a")), text(" bad", link("javascript:alert(1)")), text(" here", link("#top")), text(" again", link("https://example.com/a")))));
    const parts = unzipText(file);
    const slide = slidePart(parts, 1);
    const rels = parts["ppt/slides/_rels/slide1.xml.rels"]!;
    expect(rels).toContain('Target="https://example.com/a" TargetMode="External"');
    expect(rels).not.toContain("javascript");
    expect(slide.match(/<a:hlinkClick /g)).toHaveLength(2);
    expect(rels.match(/example\.com\/a/g)).toHaveLength(1);
    expect(paragraphs(slide)).toEqual(["ok bad here again"]);
  });

  it("writes network-path and character-reference-encoded link hrefs as plain text, and still links web and mail targets", async () => {
    const refused = ["//host/share", "\\\\host\\share", "&#47;/host/share", "&#92;&#92;host&#92;share", "&#102;ile:///etc/passwd", "&#x66;ile://host/share", "javascript&#58;alert(1)", "javascript&colon;alert(1)"];
    const allowed = [text(" web", link("https://example.com/a")), text(" mail", link("mailto:a@example.com")), text(" here", link("#top"))];
    const parts = unzipText(await exportPptx(doc(p(...refused.map((href, i) => text(`r${i} `, link(href))), ...allowed))));
    const rels = parts["ppt/slides/_rels/slide1.xml.rels"]!;
    const external = [...rels.matchAll(/<Relationship [^>]*TargetMode="External"[^>]*>/g)].map((match) => match[0]);
    expect(external).toEqual([expect.stringContaining('Target="https://example.com/a"'), expect.stringContaining('Target="mailto:a@example.com"')]);
    expect(slidePart(parts, 1).match(/<a:hlinkClick /g)).toHaveLength(2);
  });

  it("never hands network-path or character-reference-encoded image sources to loadImage", async () => {
    const refused = ["//host/share/x.png", "\\\\host\\share\\x.png", "&#47;/host/share/x.png", "&#92;&#92;host&#92;share&#92;x.png", "&#102;ile:///x.png", "&#x66;ile://host/x.png", "javascript&#58;alert(1)"];
    const loaded: string[] = [];
    const file = await exportPptx(doc(...refused.map((src) => image(src, null, 10, 10)), image(pngDataUrl, null, 10, 10), image("https://example.com/x.png", null, 10, 10)), {
      loadImage: (src) => {
        loaded.push(src);
        return src.startsWith("data:") ? { bytes: pngBytes, mime: "image/png" } : null;
      },
    });
    expect(loaded).toEqual([pngDataUrl, "https://example.com/x.png"]);
    const rels = unzipText(file)["ppt/slides/_rels/slide1.xml.rels"]!;
    const external = [...rels.matchAll(/<Relationship [^>]*TargetMode="External"[^>]*>/g)].map((match) => match[0]);
    expect(external).toEqual([expect.stringContaining('Target="https://example.com/x.png"')]);
  });

  it("writes lists with bullets, explicit numbers and task boxes, by level", async () => {
    const file = await exportPptx(
      doc(
        list("bullet_list", [item(p(text("One")), list("ordered_list", [item(p(text("Three"))), item(p(text("Four")))], { start: 3 })), item(p(text("Two")), p(text("more")))]),
        list("task_list", [{ id: "t1", type: "task_item", attrs: { checked: true }, children: [p(text("Done"))] }, { id: "t2", type: "task_item", attrs: { checked: false }, children: [p(text("Open"))] }]),
      ),
    );
    const slide = slidePart(unzipText(file), 1);
    const paras = elements(parseXml(slide)).filter((e) => e.name === "a:p");
    const describe = paras.map((para) => {
      const pPr = para.children.find((c): c is XmlElement => typeof c !== "string" && c.name === "a:pPr")!;
      const bullet = pPr.children.find((c): c is XmlElement => typeof c !== "string" && /^a:bu(Char|AutoNum|None)$/.test(c.name))!;
      const mark = bullet.name === "a:buChar" ? bullet.attrs.char : bullet.name === "a:buAutoNum" ? `#${bullet.attrs.startAt}` : "-";
      return `${pPr.attrs.lvl ?? "0"} ${mark}`;
    });
    expect(describe).toEqual(["1 •", "2 #3", "2 #4", "1 •", "1 -", "1 ☑", "1 ☐"]);
    expect(paragraphs(slide)).toEqual(["One", "Three", "Four", "Two", "more", "Done", "Open"]);
  });

  it("writes code with line breaks in a monospace face, and quotes indented in italics", async () => {
    const quote: Block = { id: "q", type: "blockquote", children: [p(text("Quoted"))] };
    const codeBlock: Block = { id: "c", type: "code_block", attrs: { language: "ts" }, content: [{ text: "a = 1\nb = 2" }] };
    const slide = slidePart(unzipText(await exportPptx(doc(quote, codeBlock, p(text("x"), hardBreak, text("y"))))), 1);
    expect(paragraphs(slide)).toEqual(["Quoted", "a = 1\nb = 2", "x\ny"]);
    expect(slide).toMatch(/<a:pPr marL="457200"[^>]*>.*?<a:rPr[^>]* i="1"[^>]*\/><a:t>Quoted/s);
    expect(slide).toMatch(/<a:latin typeface="Consolas"\/>.*<a:t>a = 1<\/a:t>/s);
  });

  it("embeds data URL images, links safe remote ones, and leaves out unsafe ones", async () => {
    const file = await exportPptx(doc(image(pngDataUrl, "dot", 10, 10), image("https://example.com/x.png", null, 10, 10), image("javascript:alert(1)", null, 10, 10), image("data:text/html,<b>x</b>", null, 10, 10)));
    const zip = unzipSync(file);
    expect(zip["ppt/media/image1.png"]).toEqual(pngBytes);
    const parts = unzipText(file);
    const rels = parts["ppt/slides/_rels/slide1.xml.rels"]!;
    expect(rels).toContain('Target="../media/image1.png"');
    expect(rels).toContain('Target="https://example.com/x.png" TargetMode="External"');
    expect(rels).not.toMatch(/javascript|text\/html/);
    expect(slidePart(parts, 1).match(/<p:pic>/g)).toHaveLength(2);
    expect(parts["[Content_Types].xml"]).toContain('Extension="png" ContentType="image/png"');
  });

  it("puts a picture at its place on the slide, with its caption under it", async () => {
    const placed = (attrs: Record<string, string>): Block => {
      const block = image(pngDataUrl, "dot", 100, 50);
      return { ...block, attrs: { ...block.attrs, ...attrs } };
    };
    const slideOf = async (attrs: Record<string, string>) => slidePart(unzipText(await exportPptx(doc(placed(attrs)))), 1);
    const [left, none, center, right] = await Promise.all([{ align: "left" }, {}, { align: "center" }, { align: "right" }].map(async (attrs) => {
      const picture = elements(parseXml(await slideOf(attrs as Record<string, string>))).find((e) => e.name === "p:pic")!;
      const { cx, cy } = elements(picture).find((e) => e.name === "a:ext")!.attrs;
      expect([Number(cx), Number(cy)]).toEqual([100 * 9525, 50 * 9525]);
      return Number(elements(picture).find((e) => e.name === "a:off")!.attrs.x);
    }));
    expect(left).toBeLessThan(center!);
    expect(center).toBeLessThan(right!);
    expect(none).toBe(center);
    expect(right! + 100 * 9525).toBeLessThanOrEqual(12192000);
    const captioned = await slideOf({ caption: "1 < 2" });
    expect(captioned).toContain("1 &lt; 2");
    expect(captioned.indexOf("1 &lt; 2")).toBeGreaterThan(captioned.indexOf("<p:pic>"));
    // A picture that can't be shown still leaves its caption.
    const refused = slidePart(unzipText(await exportPptx(doc({ id: "r", type: "image", attrs: { src: "javascript:alert(1)", caption: "Kept" } }))), 1);
    expect(refused).toContain("Kept");
  });

  it("writes a video, a sound and a file as a line with a link, or only words when it can't be followed", async () => {
    const parts = unzipText(await exportPptx(doc(
      { id: "v", type: "video_player", attrs: { src: "https://a.b/clip.mp4", caption: "Take two" } },
      { id: "f", type: "file_download", attrs: { src: "javascript:alert(1)", name: "a.pdf", size: 2000 } },
    )));
    expect(slidePart(parts, 1)).toMatch(/Video: clip\.mp4.* · Take two.*File: a\.pdf.* · 2 KB/s);
    expect(JSON.stringify(parts).match(/Take two/g)).toHaveLength(1);
    expect(parts["ppt/slides/_rels/slide1.xml.rels"]).toContain("https://a.b/clip.mp4");
    expect(JSON.stringify(parts)).not.toContain("javascript:");
  });

  it("writes a video once on a slide of a table and pictures, in the cell or beside them", async () => {
    const clip = (id: string): Block => ({ id, type: "video_player", attrs: { src: `https://a.b/${id}.mp4` } });
    const cell: Block = { id: "cell", type: "table_cell", children: [clip("inside")] };
    const table: Block = { id: "t", type: "table", children: [{ id: "row", type: "table_row", children: [cell] }] };
    const parts = unzipText(await exportPptx(doc(table, image(pngDataUrl, "dot", 100, 50), clip("beside"))));
    for (const name of ["inside.mp4", "beside.mp4"]) expect(slidePart(parts, 1).split(`Video: ${name}`)).toHaveLength(2);
  });

  it("uses loadImage, keeps pictures inside the slide, and survives a loader that throws", async () => {
    const big = image("https://example.com/big.png", "big", 5000, 4000);
    const file = await exportPptx(doc(big, image("https://example.com/fail.png", null, 10, 10)), {
      loadImage: (src) => {
        if (src.includes("fail")) throw new Error("network");
        return { bytes: pngBytes, mime: "image/png" };
      },
    });
    const slide = slidePart(unzipText(file), 1);
    const offsets = elements(parseXml(slide)).filter((e) => e.name === "p:pic").map((pic) => elements(pic));
    for (const pic of offsets) {
      const off = pic.find((e) => e.name === "a:off")!.attrs;
      const ext = pic.find((e) => e.name === "a:ext")!.attrs;
      expect(Number(off.x) + Number(ext.cx)).toBeLessThanOrEqual(12192000);
      expect(Number(off.y) + Number(ext.cy)).toBeLessThanOrEqual(6858000);
    }
    expect(offsets).toHaveLength(2);
  });

  it("writes a finite, capped size for a huge width or height", async () => {
    const wide: Block = { id: "w", type: "image", attrs: { src: "https://example.com/a.png", width: 1e308 } };
    const tall: Block = { id: "t", type: "image", attrs: { src: "https://example.com/b.png", height: 1e308 } };
    const both = image("https://example.com/c.png", null, 1e308, 1e308);
    const slide = slidePart(unzipText(await exportPptx(doc(wide, tall, both))), 1);
    const pictures = elements(parseXml(slide)).filter((e) => e.name === "p:pic");
    expect(pictures).toHaveLength(3);
    for (const pic of pictures) {
      const { x, y } = elements(pic).find((e) => e.name === "a:off")!.attrs;
      const { cx, cy } = elements(pic).find((e) => e.name === "a:ext")!.attrs;
      for (const value of [x, y, cx, cy]) expect(value).toMatch(/^-?\d+$/);
      expect(Number(cx)).toBeGreaterThanOrEqual(1);
      expect(Number(cy)).toBeGreaterThanOrEqual(1);
    }
  });

  it("treats a 0 x 0 image header as an unknown size, like the DOCX writer", async () => {
    const zeroSized = pngBytes.slice();
    zeroSized.fill(0, 16, 24);
    const slide = slidePart(unzipText(await exportPptx(doc(image("https://example.com/zero.png", null, 0, 0)), { loadImage: () => ({ bytes: zeroSized, mime: "image/png" }) })), 1);
    const ext = elements(parseXml(slide)).find((e) => e.name === "p:pic")!;
    const { cx, cy } = elements(ext).find((e) => e.name === "a:ext")!.attrs;
    expect(Number(cx)).toBeGreaterThan(1);
    expect(Number(cy)).toBeGreaterThan(1);
  });

  it("never links a relative or blob: source it could not embed, since it resolves to nothing outside the page", async () => {
    const parts = unzipText(await exportPptx(doc(p(text("Body")), image("/x.png", null, 10, 10), image("x.png", null, 10, 10), image("blob:https://a/b", null, 10, 10), image("https://example.com/y.png", null, 10, 10))));
    const rels = parts["ppt/slides/_rels/slide1.xml.rels"]!;
    expect(rels).not.toMatch(/x\.png|blob:/);
    expect(rels).toContain('Target="https://example.com/y.png" TargetMode="External"');
    expect(slidePart(parts, 1).match(/<p:pic>/g)).toHaveLength(1);
  });

  it("writes speaker notes to a notes page, and adds the notes master only when needed", async () => {
    const withNotes = unzipText(await exportPptx(doc(h(1, text("A")), notes(p(text("Say hello"))), h(1, text("B")))));
    expect(paragraphs(withNotes["ppt/notesSlides/notesSlide1.xml"]!)).toEqual(["Say hello"]);
    expect(withNotes["ppt/notesSlides/notesSlide2.xml"]).toBeUndefined();
    expect(withNotes["ppt/slides/_rels/slide1.xml.rels"]).toContain("../notesSlides/notesSlide1.xml");
    expect(withNotes["ppt/presentation.xml"]).toContain("<p:notesMasterIdLst>");
    expect(paragraphs(withNotes["ppt/slides/slide1.xml"]!)).toEqual(["A", ""]);

    const without = unzipText(await exportPptx(doc(h(1, text("A")))));
    expect(without["ppt/notesMasters/notesMaster1.xml"]).toBeUndefined();
    expect(without["ppt/presentation.xml"]).not.toContain("notesMaster");
  });

  it("an empty document is one empty slide", async () => {
    const parts = unzipText(await exportPptx(doc()));
    expect(parts["ppt/slides/slide1.xml"]).toBeDefined();
    expect(parts["ppt/slides/slide2.xml"]).toBeUndefined();
  });

  it("drops characters XML can't hold, and escapes the rest", async () => {
    const slide = slidePart(unzipText(await exportPptx(doc(p(text("a\u0000b\u001Fc <d> & \"e\" \uD800f"))))), 1);
    expect(paragraphs(slide)).toEqual(['abc <d> & "e" f']);
  });

  it("the same document gives the same bytes", async () => {
    const make = () => exportPptx(doc(h(1, text("A")), p(text("x", link("https://example.com/"))), image(pngDataUrl, null, 5, 5)));
    expect(await make()).toEqual(await make());
  });

  it("stores very short parts and compresses the rest", async () => {
    const file = await exportPptx(doc(p(...Array.from({ length: 50 }, () => text("Some words ")))));
    const parts = unzipText(file);
    const packed = new Map<string, number>();
    unzipSync(file, { filter: ({ name, size, originalSize }) => (packed.set(name, size - originalSize), false) });
    expect(packed.size).toBe(Object.keys(parts).length);
    for (const [name, xml] of Object.entries(parts)) {
      if (name === "[Content_Types].xml" || xml.length >= 512) expect(packed.get(name), name).toBeLessThan(0);
      else expect(packed.get(name), name).toBe(0);
    }
    expect(packed.get("ppt/slides/_rels/slide1.xml.rels")).toBe(0);
  });

  it("deep nesting and large documents finish in time, without overflowing the stack", async () => {
    // 20,000 nested lists and quotes, and 100 slides of heavily marked-up text (a few hundred KB).
    const nested = nestedBlock(20_000);
    const many: Block[] = [];
    for (let i = 0; i < 100; i++) many.push(h(1, text(`S${i}`)), p(...Array.from({ length: 100 }, (_, j) => text(` <&> ${j}`, j % 2 ? bold : link(`https://example.com/${i}/${j}`)))));
    // Each document is timed alone, so each gets the whole budget. This process's CPU time, not wall-clock time: on a
    // busy machine (a CI runner, other test workers) the wall clock also counts time other processes ran, which pushed
    // both documents in one export past 500 ms. One untimed export warms up, then the fastest of three counts, so a
    // garbage collection in one doesn't decide the result.
    const timed = async (name: string, hostile: Doc) => {
      const file = await exportPptx(hostile);
      let ms = Infinity;
      for (let run = 0; run < 3; run++) {
        const start = process.cpuUsage();
        await exportPptx(hostile);
        const spent = process.cpuUsage(start);
        ms = Math.min(ms, (spent.user + spent.system) / 1000);
      }
      console.log(`pptx export of the ${name} document: ${ms.toFixed(0)} ms of CPU time, fastest of 3`);
      expect(ms, name).toBeLessThan(timeBudgetMs());
      return file;
    };
    const file = await timed("deeply nested", { blocks: [nested] });
    await timed("large", { blocks: many });
    // The text goes on over as many slides as it needs.
    const parts = unzipText(file);
    const count = Object.keys(parts).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).length;
    const slide = Array.from({ length: count }, (_, i) => slidePart(parts, i + 1)).join("");
    // Indents stop growing at PowerPoint's nine levels.
    for (const match of slide.matchAll(/marL="(\d+)"/g)) expect(Number(match[1])).toBeLessThanOrEqual(342900 * 9);
    for (const match of slide.matchAll(/lvl="(\d+)"/g)) expect(Number(match[1])).toBeLessThanOrEqual(8);
    expect(paragraphs(slide).at(-1)).toBe("deep");
  });

  it("exports a document nested 40,000 levels deep in under 20 times the CPU time of one nested 5,000 levels deep", async () => {
    // The absolute budget above is loose on purpose (runners differ), so it can't tell a slow runner from a quadratic
    // step. Work linear in the depth takes 8 times as long for 8 times the depth (7 to 11 measured: the 5,000-level run is short, so noise inflates it); a step that scans
    // what it has already visited takes about 40 (39.8 measured). This process's CPU time, the sizes take turns after
    // one warm-up each, and the fastest of three is compared.
    // 20, not 12: a clean run read 11.1, and the injected quadratic read 39.8, so 20 keeps room on both sides.
    const small: Doc = { blocks: [nestedBlock(5_000)] };
    const large: Doc = { blocks: [nestedBlock(40_000)] };
    await exportPptx(small);
    await exportPptx(large);
    const ms = async (hostile: Doc) => {
      const start = process.cpuUsage();
      await exportPptx(hostile);
      const spent = process.cpuUsage(start);
      return (spent.user + spent.system) / 1000;
    };
    let smallMs = Infinity;
    let largeMs = Infinity;
    for (let run = 0; run < 3; run++) {
      smallMs = Math.min(smallMs, await ms(small));
      largeMs = Math.min(largeMs, await ms(large));
    }
    console.log(`pptx export, nested 5,000 vs 40,000 levels: ${smallMs.toFixed(0)} ms vs ${largeMs.toFixed(0)} ms of CPU time, fastest of 3`);
    expect(largeMs / Math.max(smallMs, 1)).toBeLessThan(20);
  });
});
