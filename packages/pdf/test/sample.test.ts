import { describe, expect, it } from "vitest";
import { exportPdf } from "../src/index.ts";
import { readPdf, rawObjects } from "./read-pdf.ts";
import { sampleDoc } from "./sample.ts";

describe("the sample document", () => {
  it("has the expected pages, outline, links, text order and structure", async () => {
    const bytes = await exportPdf(sampleDoc, { author: "Molat tests", footer: "Page {page} of {pages}" });
    const pdf = await readPdf(bytes);

    expect(pdf.pageCount).toBe(2);
    expect(pdf.pageSize).toEqual({ width: 595.28, height: 841.89 });
    expect(pdf.info.Title).toBe("Quarterly report");
    expect(pdf.info.Author).toBe("Molat tests");
    expect(pdf.lang).toBe("en");

    const outline = (items: typeof pdf.outline): unknown => items.map((item) => [item.title, item.page, outline(item.items)]);
    expect(outline(pdf.outline)).toEqual([
      [
        "Quarterly report",
        1,
        [["Second level", 1, [["Third", 1, [["Fourth", 1, [["Fifth", 1, [["Sixth", 1, []]]]]]]], ["Quoted heading", 1, []]]]],
      ],
    ]);

    expect(pdf.links.map(({ url, destPage }) => ({ url, destPage }))).toEqual([
      { url: "https://example.com/a?b=1&c=2", destPage: undefined },
      { url: undefined, destPage: 1 },
      // pdf.js normalizes the address; the file holds it as written.
      { url: "https://example.com/", destPage: undefined },
    ]);

    // pdf.js folds runs of spaces into one when it extracts text, so the tab and the code indent read as one space.
    expect(pdf.pageTexts[0]!.split("\n")).toEqual([
      "Quarterly report",
      "Plain, bold, italic, underlined, struck, inline code, H2O and x2.",
      "Highlights: default green custom and bold italic",
      "A link, an internal one and a bold link.",
      "Line one",
      "line two with a tab",
      "Second level",
      "Third",
      "Fourth",
      "Fifth",
      "Sixth",
      "First bullet",
      "Second bullet",
      "A second paragraph in the same item",
      "1. Nested one",
      "2. Nested two",
      "Deeper",
      "Third bullet",
      "1. Step one",
      "2. Step two",
      "Done thing",
      "Open thing",
      "Nested done",
      "Quoted text",
      "Quoted heading",
      "Nested quote",
      "List in a quote",
      "const x = 1;",
      "if (x) {",
      "return x;",
      "}",
      "plain code",
      "Page 1 of 2",
    ]);
    // The remote image has no loader here, so it is a placeholder that keeps the size the block gives.
    expect(pdf.pageTexts[1]!.split("\n")).toEqual(["Image not available", "The end.", "Page 2 of 2"]);

    expect(pdf.structRoles[0]).toEqual(
      expect.arrayContaining(["Document", "H1", "P", "H2", "H6", "L", "LI", "Lbl", "LBody", "BlockQuote", "Code"]),
    );
    expect(pdf.structRoles[1]).toEqual(expect.arrayContaining(["Figure", "P"]));
    expect(pdf.figureAlts).toEqual(["A pixel", "Image not available"]);

    // Without font files, text uses the standard fonts, which are not embedded.
    const fonts = rawObjects(bytes).filter((object) => /\/Type \/Font[ >]/.test(object.dict));
    expect(fonts.map((font) => /\/BaseFont \/(\S+)/.exec(font.dict)![1]).sort()).toEqual([
      "Courier",
      "Helvetica",
      "Helvetica-Bold",
      "Helvetica-BoldOblique",
      "Helvetica-Oblique",
    ]);
  });

  it("gives the same bytes for the same document", async () => {
    const [a, b] = await Promise.all([exportPdf(sampleDoc), exportPdf(sampleDoc)]);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });
});
