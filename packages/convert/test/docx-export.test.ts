import { describe, expect, it } from "vitest";
import { unzipSync } from "fflate";
import { exportDocx } from "../src/index.ts";
import { doc, image, p, prettyXml, text, unzipText, pngBytes, pngDataUrl } from "./kit.ts";
import { sampleDoc } from "./sample.ts";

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
