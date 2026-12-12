import { describe, expect, it } from "vitest";
import { unzipSync } from "fflate";
import type { Block, Doc } from "@molat/engine";
import { exportPptx } from "../src/index.ts";
import { childElements, parseXml, type XmlElement } from "../src/xml.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";
import {
  bold,
  code,
  codeBlock,
  doc,
  h,
  hardBreak,
  highlight,
  hr,
  image,
  italic,
  li,
  link,
  ol,
  p,
  pngBytes,
  pngDataUrl,
  prettyXml,
  quote,
  strike,
  sup,
  task,
  tasks,
  text,
  ul,
  underline,
  unzipText,
} from "./kit.ts";

let noteCount = 0;
const notes = (...children: Block[]): Block => ({ id: `note${++noteCount}`, type: "notes", children });

const deck = doc(
  h(1, text("Molat decks")),
  p(text("Headings become "), text("slides", bold), text(", and "), text("links", link("https://example.com/a?b=1&c=2")), text(" stay live.")),
  ul(li(p(text("First"))), li(p(text("Second")), ul(li(p(text("Nested", italic)))))),
  notes(p(text("Say hello. Mention the "), text("engine", code), text("."))),
  h(1, text("Numbers")),
  ol(li(p(text("One"))), li(p(text("Two")))),
  tasks(task(true, p(text("Done"))), task(false, p(text("Not yet")))),
  quote(p(text("Quoted"))),
  hr(),
  p(text("Untitled, "), text("marked", highlight("#fde68a")), text(" up", underline, strike), text("2", sup), hardBreak, text("next line")),
  codeBlock("a < b\nc && d"),
  image(pngDataUrl, "a dot", 400, 300),
);

async function partsOf(value: Doc, options?: Parameters<typeof exportPptx>[1]) {
  const file = await exportPptx(value, options);
  return { file, entries: unzipSync(file), xml: unzipText(file) };
}

const relsOf = (xml: string) =>
  childElements(parseXml(xml)).map((rel) => ({ id: rel.attrs.Id!, type: rel.attrs.Type!.split("/").pop()!, target: rel.attrs.Target!, isExternal: rel.attrs.TargetMode === "External" }));

/** Resolves a relationship target against the folder of the part that owns the .rels file. */
function resolveTarget(relsPath: string, target: string): string {
  const owner = relsPath.replace(/(^|\/)_rels\/([^/]*)\.rels$/, "$1$2");
  const folder = owner.slice(0, owner.lastIndexOf("/") + 1);
  const parts = (folder + target).split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return out.join("/");
}

describe("PPTX export", () => {
  it("writes a package where every part has a content type and every internal relationship resolves", async () => {
    const { entries, xml } = await partsOf(deck);
    const names = Object.keys(entries);
    expect(names[0]).toBe("[Content_Types].xml");
    const types = parseXml(xml["[Content_Types].xml"]!);
    const overrides = new Set(childElements(types, "ct:Override").map((o) => o.attrs.PartName!.slice(1)));
    const defaults = new Set(childElements(types, "ct:Default").map((d) => d.attrs.Extension!));
    for (const name of names) {
      if (name === "[Content_Types].xml") continue;
      expect(overrides.has(name) || defaults.has(name.split(".").pop()!), name).toBe(true);
    }
    for (const override of overrides) expect(names, override).toContain(override);
    for (const name of names.filter((n) => n.endsWith(".rels"))) {
      for (const rel of relsOf(xml[name]!)) {
        if (!rel.isExternal) expect(names, `${name} → ${rel.target}`).toContain(resolveTarget(name, rel.target));
      }
    }
    // Every XML part parses.
    for (const [name, source] of Object.entries(xml)) expect(() => parseXml(source), name).not.toThrow();
  });

  it("makes one slide per heading and per rule, with the heading as the title placeholder", async () => {
    const { xml } = await partsOf(deck);
    const presentation = xml["ppt/presentation.xml"]!;
    expect(presentation.match(/<p:sldId /g)).toHaveLength(3);
    expect(presentation).toContain('<p:sldSz cx="12192000" cy="6858000"/>');
    expect(xml["ppt/slides/slide1.xml"]).toContain('<p:ph type="title"/>');
    expect(xml["ppt/slides/slide1.xml"]).toContain("<a:t>Molat decks</a:t>");
    expect(xml["ppt/slides/slide2.xml"]).toContain("<a:t>Numbers</a:t>");
    // After the rule: no title.
    expect(xml["ppt/slides/slide3.xml"]).not.toContain('type="title"');
    expect(xml["ppt/slides/slide3.xml"]).toContain("<a:t>Untitled, </a:t>");
  });

  it("follows the slide options of @molat/present", async () => {
    const { xml } = await partsOf(doc(h(1, text("A")), h(2, text("B")), p(text("c"))), { headingLevel: 2 });
    expect(xml["ppt/presentation.xml"]!.match(/<p:sldId /g)).toHaveLength(2);
    const { xml: one } = await partsOf(doc(h(1, text("A")), h(2, text("B")), p(text("c"))));
    expect(one["ppt/presentation.xml"]!.match(/<p:sldId /g)).toHaveLength(1);
  });

  it("puts speaker notes on the notes page and never on the slide", async () => {
    const { xml, entries } = await partsOf(deck);
    expect(xml["ppt/notesSlides/notesSlide1.xml"]).toContain("<a:t>Say hello. Mention the </a:t>");
    expect(xml["ppt/slides/slide1.xml"]).not.toContain("Say hello");
    expect(relsOf(xml["ppt/slides/_rels/slide1.xml.rels"]!).map((r) => r.type)).toContain("notesSlide");
    // Slides without notes get no notes page.
    expect(Object.keys(entries).filter((name) => name.startsWith("ppt/notesSlides/") && name.endsWith(".xml"))).toEqual(["ppt/notesSlides/notesSlide1.xml"]);
    expect(xml["[Content_Types].xml"]).toContain('PartName="/ppt/notesSlides/notesSlide1.xml"');
  });

  it("writes lists as bulleted, numbered and checkbox paragraphs, nested by level", async () => {
    const { xml } = await partsOf(doc(h(1, text("L")), ul(li(p(text("a")), ul(li(p(text("b")))))), ol(li(p(text("c")))), { ...ol(li(p(text("d")))), attrs: { start: 4 } }, tasks(task(true, p(text("e"))))));
    const slide = xml["ppt/slides/slide1.xml"]!;
    expect(slide).toMatch(/<a:pPr marL="342900" indent="-342900" lvl="0"><a:spcBef><a:spcPts val="\d+"\/><\/a:spcBef><a:buFont typeface="Arial"\/><a:buChar char="•"\/><\/a:pPr><a:r><a:rPr [^>]*\/><a:t>a<\/a:t>/);
    expect(slide).toContain('<a:pPr marL="685800" indent="-342900" lvl="1">');
    expect(slide).toContain('<a:buChar char="–"/>');
    expect(slide).toContain('<a:buAutoNum type="arabicPeriod"/>');
    expect(slide).toContain('<a:buAutoNum type="arabicPeriod" startAt="4"/>');
    expect(slide).toContain('<a:buChar char="☑"/>');
  });

  it("writes marks as run properties", async () => {
    const { xml } = await partsOf(deck);
    const slide1 = xml["ppt/slides/slide1.xml"]!;
    const slide3 = xml["ppt/slides/slide3.xml"]!;
    expect(slide1).toMatch(/<a:rPr [^>]*b="1"[^>]*\/><a:t>slides<\/a:t>/);
    expect(slide1).toMatch(/<a:rPr [^>]*i="1"[^>]*\/><a:t>Nested<\/a:t>/);
    expect(slide3).toMatch(/<a:rPr [^>]*u="sng" strike="sngStrike"[^>]*\/><a:t> up<\/a:t>/);
    expect(slide3).toMatch(/<a:rPr [^>]*baseline="30000"[^>]*\/><a:t>2<\/a:t>/);
    expect(slide3).toContain('<a:highlight><a:srgbClr val="FDE68A"/></a:highlight>');
    expect(slide3).toContain("<a:br>");
    // Code blocks: monospaced, line breaks kept, text escaped.
    expect(slide3).toContain('<a:latin typeface="Courier New"/>');
    expect(slide3).toContain("<a:t>a &lt; b</a:t>");
    expect(slide3).toContain("<a:t>c &amp;&amp; d</a:t>");
    expect(xml["ppt/notesSlides/notesSlide1.xml"]).toMatch(/<a:latin typeface="Courier New"\/>.*?<a:t>engine<\/a:t>/);
  });

  it("links only to targets documents may link to", async () => {
    const { xml } = await partsOf(
      doc(
        h(1, text("Links")),
        p(text("web", link("https://example.com/a?b=1&c=2")), text("mail", link("mailto:a@example.com")), text("bad", link("javascript:alert(1)")), text("ref", link("java&#58;script:x")), text("anchor", link("#intro"))),
      ),
    );
    const rels = relsOf(xml["ppt/slides/_rels/slide1.xml.rels"]!).filter((r) => r.type === "hyperlink");
    expect(rels.map((r) => [r.target, r.isExternal])).toEqual([
      ["https://example.com/a?b=1&c=2", true],
      ["mailto:a@example.com", true],
      ["java&#58;script:x", true],
    ]);
    const slide = xml["ppt/slides/slide1.xml"]!;
    expect(slide.match(/<a:hlinkClick /g)).toHaveLength(3);
    expect(slide).toMatch(/<a:rPr [^>]*\/><a:t>bad<\/a:t>/);
    expect(slide).toMatch(/<a:rPr [^>]*\/><a:t>anchor<\/a:t>/);
  });

  it("embeds data URL images, links http images it can't load, and leaves out unsafe or unsupported ones", async () => {
    const asked: string[] = [];
    const { xml, entries } = await partsOf(
      doc(
        h(1, text("Pictures")),
        image(pngDataUrl, "dot", 10, 10),
        image("https://example.com/x.png", null, 10, 10),
        image("javascript:alert(1)", null, 10, 10),
        image("data:image/svg+xml;base64,PHN2Zy8+", null, 10, 10),
        image("data:image/avif;base64,AAAA", null, 10, 10),
        image("/relative.png", null, 10, 10),
      ),
      {
        loadImage: (src) => {
          asked.push(src);
          return src === pngDataUrl ? { bytes: pngBytes, mime: "image/png" } : src.startsWith("data:") ? { bytes: new Uint8Array(4), mime: "image/avif" } : null;
        },
      },
    );
    // Unsafe sources are never handed to loadImage.
    expect(asked).toEqual([pngDataUrl, "https://example.com/x.png", "data:image/avif;base64,AAAA", "/relative.png"]);
    expect(entries["ppt/media/image1.png"]).toEqual(pngBytes);
    expect(Object.keys(entries).filter((name) => name.startsWith("ppt/media/"))).toEqual(["ppt/media/image1.png"]);
    const rels = relsOf(xml["ppt/slides/_rels/slide1.xml.rels"]!).filter((r) => r.type === "image");
    expect(rels.map((r) => [r.target, r.isExternal])).toEqual([
      ["../media/image1.png", false],
      ["https://example.com/x.png", true],
    ]);
    const slide = xml["ppt/slides/slide1.xml"]!;
    expect(slide.match(/<p:pic>/g)).toHaveLength(2);
    expect(slide).toContain('descr="dot"');
    expect(slide).toContain(`<a:blip r:link="${rels[1]!.id}"/>`);
    expect(xml["[Content_Types].xml"]).toContain('<Default Extension="png" ContentType="image/png"/>');
  });

  it("fits pictures beside the text without stretching them", async () => {
    const { xml } = await partsOf(doc(h(1, text("Side by side")), p(text("words")), image(pngDataUrl, null, 400, 200)));
    const slide = parseXml(xml["ppt/slides/slide1.xml"]!);
    const frames = [...xml["ppt/slides/slide1.xml"]!.matchAll(/<a:off x="(\d+)" y="(\d+)"\/><a:ext cx="(\d+)" cy="(\d+)"\/>/g)].map((m) => m.slice(1).map(Number));
    // The group, the text box, then the picture.
    const [, box, picture] = frames as [number[], number[], number[]];
    expect(picture[0]!).toBeGreaterThan(box[0]! + box[2]!);
    expect(picture[2]! / picture[3]!).toBeCloseTo(2, 3);
    expect(picture[0]! + picture[2]!).toBeLessThanOrEqual(609600 + 10972800);
    expect(slide.name).toBe("p:sld");
  });

  it("sizes a picture whose header reads 0 × 0 from the block, or as a 4:3 box", async () => {
    const zeroSize = pngBytes.slice();
    zeroSize.fill(0, 16, 24); // IHDR width and height
    const { xml } = await partsOf(doc(h(1, text("Zero")), image("https://example.com/zero.png", null, null as unknown as number, null as unknown as number)), {
      loadImage: () => ({ bytes: zeroSize, mime: "image/png" }),
    });
    const slide = xml["ppt/slides/slide1.xml"]!;
    const ext = /<p:pic>.*?<a:ext cx="([^"]+)" cy="([^"]+)"\/>/.exec(slide)!;
    expect(Number.isInteger(Number(ext[1]))).toBe(true);
    expect(Number(ext[1]) / Number(ext[2])).toBeCloseTo(4 / 3, 3);
  });

  it("shrinks the text size on a slide with a lot of text", async () => {
    const few = (await partsOf(doc(h(1, text("Short")), p(text("One line"))))).xml["ppt/slides/slide1.xml"]!;
    const many = (await partsOf(doc(h(1, text("Long")), ...Array.from({ length: 30 }, (_, i) => p(text(`Line ${i} with some words in it`)))))).xml["ppt/slides/slide1.xml"]!;
    const sizeOf = (slide: string) => Number(/<a:rPr lang="en-US" sz="(\d+)"[^>]*\/><a:t>(?:One|Line 0)/.exec(slide)?.[1]);
    expect(sizeOf(few)).toBe(2400);
    expect(sizeOf(many)).toBeLessThan(2400);
    expect(sizeOf(many)).toBeGreaterThanOrEqual(1000);
  });

  it("writes an empty deck for an empty document", async () => {
    const { xml } = await partsOf(doc());
    expect(xml["ppt/presentation.xml"]).toContain("<p:sldIdLst/>");
    expect(Object.keys(xml).filter((name) => name.startsWith("ppt/slides/"))).toEqual([]);
  });

  it("gives the same bytes for the same document", async () => {
    expect(await exportPptx(deck)).toEqual(await exportPptx(deck));
  });

  it("drops characters XML can't hold", async () => {
    const { xml } = await partsOf(doc(h(1, text("T\u0001i\uD800t￾le")), p(text("a\u0000b"))));
    expect(xml["ppt/slides/slide1.xml"]).toContain("<a:t>Title</a:t>");
    expect(xml["ppt/slides/slide1.xml"]).toContain("<a:t>ab</a:t>");
  });

  it("matches the golden XML", async () => {
    const { xml } = await partsOf(deck);
    for (const name of ["ppt/slides/slide1.xml", "ppt/slides/slide3.xml", "ppt/notesSlides/notesSlide1.xml", "ppt/presentation.xml", "[Content_Types].xml"]) {
      await expect(prettyXml(xml[name]!)).toMatchFileSnapshot(`golden/pptx_${name.replace(/[\[\]]/g, "").replace(/\//g, "_")}`);
    }
  });

  describe("on hostile documents", () => {
    const timed = async (run: () => Promise<unknown>) => {
      await run(); // warm-up
      const start = performance.now();
      await run();
      return performance.now() - start;
    };
    const nested = (type: string, depth: number, leaf: Block): Block => {
      let block = leaf;
      for (let i = 0; i < depth; i++) {
        block = type === "blockquote" ? { id: `q${i}`, type, children: [block] } : { id: `l${i}`, type: "bullet_list", children: [{ id: `i${i}`, type: "list_item", children: [p(text(`${i}`)), block] }] };
      }
      return block;
    };

    it("handles quotes and lists nested far past the schema's limit without recursion", async () => {
      const value = doc(h(1, text("Deep")), nested("blockquote", 20000, p(text("bottom"))), nested("bullet_list", 5000, p(text("leaf"))), notes(nested("blockquote", 20000, p(text("note")))));
      expect(await timed(() => exportPptx(value))).toBeLessThan(timeBudgetMs());
      const { xml } = await partsOf(value);
      expect(xml["ppt/slides/slide1.xml"]).toContain("<a:t>bottom</a:t>");
      expect(xml["ppt/slides/slide1.xml"]).toContain('lvl="8"');
      expect(xml["ppt/slides/slide1.xml"]).not.toContain('lvl="9"');
      expect(xml["ppt/notesSlides/notesSlide1.xml"]).toContain("<a:t>note</a:t>");
    });

    it("handles a thousand slides with links and images", async () => {
      const blocks: Block[] = [];
      for (let i = 0; i < 1000; i++) {
        blocks.push(h(1, text(`S${i}`, link(`https://example.com/${i}`))), p(text("x".repeat(40), link("javascript:void(0)"))), image(`https://example.com/${i % 50}.png`, null, 1, 1));
      }
      const value = doc(...blocks);
      expect(await timed(() => exportPptx(value))).toBeLessThan(timeBudgetMs());
    });

    it("handles one very long paragraph", async () => {
      const value = doc(h(1, text("Long")), p(text("<&>\n".repeat(80000))), p(text("w ".repeat(150000), bold)));
      expect(await timed(() => exportPptx(value))).toBeLessThan(timeBudgetMs());
    });

    it("treats ids, types and mime types named after built-ins as plain values", async () => {
      const value: Doc = {
        blocks: [
          { id: "__proto__", type: "heading", attrs: { level: 1 }, content: [{ text: "constructor" }] },
          { id: "constructor", type: "constructor", content: [{ text: "kept" }] },
          { id: "toString", type: "__proto__", children: [p(text("child"))] },
          image("data:image/png;base64,AAAA", null, 1, 1),
        ],
      };
      const { xml, entries } = await partsOf(value, { loadImage: () => ({ bytes: new Uint8Array(4), mime: "constructor" }) });
      expect(xml["ppt/slides/slide1.xml"]).toContain("<a:t>kept</a:t>");
      expect(xml["ppt/slides/slide1.xml"]).toContain("<a:t>child</a:t>");
      expect(Object.keys(entries).filter((name) => name.startsWith("ppt/media/"))).toEqual([]);
    });
  });
});
