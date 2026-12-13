import { describe, expect, it } from "vitest";
import { unzipSync } from "fflate";
import { defineBlock } from "@molat/engine";
import type { Block } from "@molat/engine";
import { exportDocx } from "../src/index.ts";
import { bold, doc, image, link, p, prettyXml, text, unzipText, pngBytes, pngDataUrl } from "./kit.ts";
import { sampleDoc } from "./sample.ts";
import { timeBudgetMs } from "../../../test-support/time-budget.ts";

describe("DOCX export", () => {
  it("writes the package parts Word needs, [Content_Types].xml first", async () => {
    const file = await exportDocx(sampleDoc);
    const names = Object.keys(unzipSync(file));
    expect(names[0]).toBe("[Content_Types].xml");
    expect(names).toEqual(
      expect.arrayContaining([
        "_rels/.rels",
        "word/document.xml",
        "word/_rels/document.xml.rels",
        "word/styles.xml",
        "word/numbering.xml",
        "word/settings.xml",
        "word/media/image1.png",
      ]),
    );
  });

  it("matches the golden XML", async () => {
    const parts = unzipText(await exportDocx(sampleDoc));
    for (const name of ["word/document.xml", "word/numbering.xml", "word/styles.xml", "word/_rels/document.xml.rels", "[Content_Types].xml"]) {
      await expect(prettyXml(parts[name]!)).toMatchFileSnapshot(`golden/${name.replace(/[\[\]]/g, "").replace(/\//g, "_")}`);
    }
  });

  it("embeds data URL images and links the rest", async () => {
    const file = await exportDocx(doc(image(pngDataUrl, "dot", 10, 10), image("https://example.com/x.png", null, 10, 10)));
    expect(unzipSync(file)["word/media/image1.png"]).toEqual(pngBytes);
    const rels = unzipText(file)["word/_rels/document.xml.rels"]!;
    expect(rels).toContain('Target="media/image1.png"');
    expect(rels).toContain('Target="https://example.com/x.png" TargetMode="External"');
  });

  it("uses loadImage to embed remote images, sized from the file when the block has no size", async () => {
    const loaded: string[] = [];
    const file = await exportDocx(
      { blocks: [{ id: "i", type: "image", attrs: { src: "https://example.com/x.png", alt: null, width: null, height: null } }] },
      {
        loadImage: (src) => {
          loaded.push(src);
          return { bytes: pngBytes, mime: "image/png" };
        },
      },
    );
    expect(loaded).toEqual(["https://example.com/x.png"]);
    const xml = unzipText(file)["word/document.xml"]!;
    // 1×1 pixel = 9525 EMU.
    expect(xml).toContain('<wp:extent cx="9525" cy="9525"/>');
  });

  it("embeds JPEG data URLs labelled image/jpg, and leaves out data URLs Word cannot hold instead of linking them", async () => {
    const jpegHeader = "/9j/4AAQSkZJRgABAQ=="; // FF D8 FF E0 … JFIF
    const file = await exportDocx(doc(image(`data:image/jpg;base64,${jpegHeader}`, null, 10, 10), image("data:image/avif;base64,AAAA", null, 10, 10), p(text("after"))));
    const parts = unzipText(file);
    expect(Object.keys(unzipSync(file))).toContain("word/media/image1.jpeg");
    expect(parts["[Content_Types].xml"]).toContain('<Default Extension="jpeg" ContentType="image/jpeg"/>');
    expect(parts["word/_rels/document.xml.rels"]).not.toContain("data:");
    expect(parts["word/document.xml"]!.match(/<w:drawing>/g)).toHaveLength(1);
  });

  it("does not take a MIME type named after a built-in for a known format", async () => {
    const file = await exportDocx(doc(image("data:constructor;base64,AAAA", null, 10, 10), image("data:toString;base64,AAAA", null, 10, 10)));
    expect(Object.keys(unzipSync(file)).filter((name) => name.startsWith("word/media/"))).toEqual([]);
    expect(unzipText(file)["word/document.xml"]).not.toContain("<w:drawing>");
  });

  it("loads at most 4 images at once and names media in document order", async () => {
    let inFlight = 0;
    let peak = 0;
    const sources = Array.from({ length: 10 }, (_, i) => `https://example.com/${i}.png`);
    const file = await exportDocx(doc(...sources.map((src) => image(src, null, 1, 1))), {
      loadImage: async (src) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        // Later images finish first.
        await new Promise((resolve) => setTimeout(resolve, 50 - Number(/(\d+)\.png/.exec(src)![1]) * 5));
        inFlight--;
        return { bytes: Uint8Array.of(Number(/(\d+)\.png/.exec(src)![1])), mime: "image/png" };
      },
    });
    expect(peak).toBe(4);
    const media = unzipSync(file);
    sources.forEach((_, i) => expect(media[`word/media/image${i + 1}.png`]).toEqual(Uint8Array.of(i)));
  });

  it("writes links the engine refuses as plain text, with no relationship", async () => {
    const parts = unzipText(await exportDocx(doc(p(text("bad", link("javascript:alert(1)")), text(" file", link("file:///etc/passwd")), text(" ok", link("https://example.com"))))));
    const xml = parts["word/document.xml"]!;
    expect(xml.match(/<w:hyperlink/g)).toHaveLength(1);
    expect(xml).toContain('<w:t xml:space="preserve">bad</w:t>');
    expect(parts["word/_rels/document.xml.rels"]).not.toMatch(/javascript|file:/);
  });

  it("writes network-path and character-reference-encoded link hrefs as plain text, and still links web, mail and in-document targets", async () => {
    const refused = ["//host/share", "\\\\host\\share", "&#47;/host/share", "&#92;&#92;host&#92;share", "&#102;ile:///etc/passwd", "&#x66;ile://host/share", "javascript&#58;alert(1)", "javascript&colon;alert(1)"];
    const allowed = [text(" web", link("https://example.com/a")), text(" mail", link("mailto:a@example.com")), text(" here", link("#top"))];
    const parts = unzipText(await exportDocx(doc(p(...refused.map((href, i) => text(`r${i} `, link(href))), ...allowed))));
    const rels = parts["word/_rels/document.xml.rels"]!;
    const external = [...rels.matchAll(/<Relationship [^>]*TargetMode="External"[^>]*>/g)].map((match) => match[0]);
    expect(external).toEqual([expect.stringContaining('Target="https://example.com/a"'), expect.stringContaining('Target="mailto:a@example.com"')]);
    const xml = parts["word/document.xml"]!;
    expect(xml.match(/<w:hyperlink /g)).toHaveLength(3);
    expect(xml).toContain('<w:hyperlink w:anchor="top">');
  });

  it("never writes image sources the engine refuses as external relationships, nor hands them to loadImage", async () => {
    const refused = [
      "file:///etc/passwd.png",
      "file://host/share/x.png",
      "javascript:alert(1)",
      "\\\\host\\share\\x.png",
      "//host/share/x.png",
      "&#102;ile://host/share/x.png",
      "&#x66;ile:///x.png",
      "javascript&#58;alert(1)",
      "&#92;&#92;host&#92;share&#92;x.png",
      "&#47;/host/share/x.png",
      "&#00000102;ile://host/x.png",
      "&#x0000066;ile://host/x.png",
      "javascript&#0000000058;alert(1)",
      "&#X00000000000000000000000000005c;&#x5C;host&#92;share&#92;x.png",
    ];
    const loaded: string[] = [];
    const file = await exportDocx(doc(...refused.map((src) => image(src, null, 10, 10)), image(pngDataUrl, null, 10, 10), image("https://example.com/x.png", null, 10, 10)), {
      loadImage: (src) => {
        loaded.push(src);
        return src.startsWith("data:") ? { bytes: pngBytes, mime: "image/png" } : null;
      },
    });
    const parts = unzipText(file);
    const rels = parts["word/_rels/document.xml.rels"]!;
    const external = [...rels.matchAll(/<Relationship [^>]*TargetMode="External"[^>]*>/g)].map((match) => match[0]);
    expect(external).toEqual([expect.stringContaining('Target="https://example.com/x.png"')]);
    expect(rels).toContain('Target="media/image1.png"');
    expect(loaded).toEqual([pngDataUrl, "https://example.com/x.png"]);
    expect(parts["word/document.xml"]!.match(/<w:drawing>/g)).toHaveLength(2);
  });

  it("checks a few hundred KB of hostile character references within the time budget", async () => {
    const hostile = [
      "&#".repeat(60_000),
      "&#x".repeat(40_000),
      "&#" + "0".repeat(200_000) + "102;",
      "&#x" + "0".repeat(200_000),
      ("&#9999999999999999;" + "&colon").repeat(10_000),
    ];
    const run = () => exportDocx(doc(...hostile.map((junk) => image(junk + "file://host/x.png", null, 10, 10))), { loadImage: () => null });
    await run();
    const started = performance.now();
    const file = await run();
    expect(performance.now() - started).toBeLessThan(timeBudgetMs());
    expect(unzipText(file)["word/_rels/document.xml.rels"]).not.toContain('TargetMode="External"');
  });

  it("scales images wider than the text column down to fit, keeping the aspect ratio", async () => {
    const xml = unzipText(await exportDocx(doc(image(pngDataUrl, null, 1248, 200))))["word/document.xml"]!;
    expect(xml).toContain(`<wp:extent cx="${624 * 9525}" cy="${100 * 9525}"/>`);
  });

  it("gives every list its own numbering instance so each one counts from 1", async () => {
    const numbering = unzipText(await exportDocx(sampleDoc))["word/numbering.xml"]!;
    const numIds = [...numbering.matchAll(/<w:num w:numId="(\d+)">/g)].map((m) => m[1]);
    expect(numIds.length).toBeGreaterThan(5);
    expect(new Set(numIds).size).toBe(numIds.length);
    expect(numbering).toContain('<w:startOverride w:val="1"/>');
  });

  it("produces the same bytes for the same document", async () => {
    expect(await exportDocx(sampleDoc)).toEqual(await exportDocx(sampleDoc));
  });

  it("writes one empty paragraph for an empty document", async () => {
    const xml = unzipText(await exportDocx(doc()))["word/document.xml"]!;
    expect(xml).toContain("<w:body><w:p/><w:sectPr>");
  });

  it("drops characters XML 1.0 cannot carry", async () => {
    const xml = unzipText(await exportDocx(doc(p(text("a\u0000b\u000Bc￾d\uD800e")))))["word/document.xml"]!;
    expect(xml).toContain(">abcde</w:t>");
  });
});

describe("DOCX export of custom blocks", () => {
  const card = defineBlock({
    type: "card",
    spec: { kind: "atom", attrs: { href: { validate: (value) => typeof value === "string" } } },
    toInlines: (block) => [{ text: "Card ", marks: [bold] }, { text: String(block.attrs?.href), marks: [link(String(block.attrs?.href))] }],
  });
  const cardBlock: Block = { id: "c", type: "card", attrs: { href: "https://example.com/a?b=1&c=<2>" } };

  it("writes a custom block as a paragraph of its text form", async () => {
    const parts = unzipText(await exportDocx(doc(p(text("before")), cardBlock), { blocks: [card] }));
    const xml = parts["word/document.xml"]!;
    expect(xml).toContain("<w:t xml:space=\"preserve\">Card </w:t>");
    expect(xml).toMatch(/<w:hyperlink r:id="rId\d+">.*https:\/\/example\.com\/a\?b=1&amp;c=&lt;2&gt;.*<\/w:hyperlink>/);
    expect(parts["word/_rels/document.xml.rels"]).toContain('Target="https://example.com/a?b=1&amp;c=&lt;2&gt;" TargetMode="External"');
  });

  it("leaves a custom block out when it has no text form, or its toInlines throws, and still links only safe URLs", async () => {
    const broken = defineBlock({ type: "card", spec: { kind: "atom", attrs: { href: { validate: () => true } } }, toInlines: () => { throw new Error("bug"); } });
    const unsafe: Block = { id: "u", type: "card", attrs: { href: "javascript:alert(1)" } };
    expect(unzipText(await exportDocx(doc(cardBlock), { blocks: [broken] }))["word/document.xml"]).not.toContain("Card");
    for (const output of [[null], [{ text: "Card", marks: "bold" }], [{ text: "Card", marks: [null] }]]) {
      const malformed = defineBlock({ type: "card", spec: { kind: "atom", attrs: { href: { validate: () => true } } }, toInlines: () => output as never });
      expect(unzipText(await exportDocx(doc(cardBlock), { blocks: [malformed] }))["word/document.xml"]).not.toContain("Card");
    }
    expect(unzipText(await exportDocx(doc(cardBlock)))["word/document.xml"]).not.toContain("Card");
    const parts = unzipText(await exportDocx(doc(unsafe), { blocks: [card] }));
    expect(parts["word/document.xml"]).not.toContain("<w:hyperlink");
    expect(parts["word/_rels/document.xml.rels"]).not.toContain("javascript:");
  });
});
