import { describe, expect, it } from "vitest";
import { exportPdf, exportSlidesPdf, PdfFontError } from "../src/index.ts";
import { parseFont } from "../src/fonts/opentype.ts";
import { asciiGlyphs, buildTestFont } from "./font-builder.ts";
import { bold, code, doc, h, italic, p, text } from "./kit.ts";
import { latin1, rawObjects, readPdf } from "./read-pdf.ts";

const latin = buildTestFont({
  name: "TestSans",
  glyphs: [
    ...asciiGlyphs(),
    // é is built from e and an accent glyph, like real fonts do.
    { chars: "́", advance: 0 },
    { chars: "é", advance: 500, parts: [0x65 - 0x20 + 1, 0x7e - 0x20 + 2] },
  ],
});
const bengaliAndCjk = buildTestFont({
  name: "TestWorld",
  glyphs: [{ chars: "অ", advance: 600 }, { chars: "আ", advance: 600 }, { chars: "ক", advance: 600 }, { chars: "中", advance: 1000 }, { chars: "文", advance: 1000 }, { chars: "😀", advance: 1000 }],
});

function embeddedFonts(bytes: Uint8Array) {
  const objects = rawObjects(bytes);
  return objects
    .filter((object) => object.dict.includes("/Subtype /Type0"))
    .map((type0) => {
      const baseFont = /\/BaseFont \/(\S+)/.exec(type0.dict)![1]!;
      const cidFontId = Number(/\/DescendantFonts \[(\d+) 0 R\]/.exec(type0.dict)![1]);
      const cidFont = objects.find((object) => object.id === cidFontId)!;
      const descriptor = objects.find((object) => object.id === Number(/\/FontDescriptor (\d+) 0 R/.exec(cidFont.dict)![1]))!;
      const program = objects.find((object) => object.id === Number(/\/FontFile2 (\d+) 0 R/.exec(descriptor.dict)![1]))!;
      const toUnicode = objects.find((object) => object.id === Number(/\/ToUnicode (\d+) 0 R/.exec(type0.dict)![1]))!;
      return { baseFont, cidFont: cidFont.dict, program: program.stream!, toUnicode: new TextDecoder().decode(toUnicode.stream) };
    });
}

describe("fonts", () => {
  it("embeds a subset of the given font with a ToUnicode map, so text can be extracted", async () => {
    const bytes = await exportPdf(doc(p(text("Café au lait"))), { fonts: { regular: latin } });
    const [font, ...others] = embeddedFonts(bytes);
    expect(others).toEqual([]);
    expect(font!.baseFont).toMatch(/^[A-Z]{6}\+TestSans$/);
    expect(font!.cidFont).toContain("/CIDToGIDMap /Identity");

    // The subset keeps glyph ids but empties every glyph that isn't drawn; é keeps the parts it is built from.
    const original = parseFont(latin, "original");
    const drawn = new Set([..."Café au lait"].map((char) => original.glyphOf(char.codePointAt(0)!)));
    const { kept, numGlyphs } = glyphsWithOutlines(font!.program);
    expect(numGlyphs).toBe(original.numGlyphs);
    expect(kept).toEqual(new Set([...drawn, original.glyphOf(0x65), original.glyphOf(0x301)].filter((glyph) => glyph !== original.glyphOf(0x20))).add(0));
    expect(font!.program.length).toBeLessThan(latin.length);

    expect(font!.toUnicode).toContain(`<${hex4(original.glyphOf(0xe9))}> <00E9>`);
    const pdf = await readPdf(bytes);
    expect(pdf.text).toBe("Café au lait");
  });

  it("draws characters the style's font lacks with a fallback font, including astral ones", async () => {
    const bytes = await exportPdf(doc(p(text("Hi অআক 中文 😀"))), { fonts: { regular: latin, fallback: [bengaliAndCjk] } });
    expect(embeddedFonts(bytes).map((font) => font.baseFont.slice(7)).sort()).toEqual(["TestSans", "TestWorld"]);
    const pdf = await readPdf(bytes);
    expect(pdf.text).toBe("Hi অআক 中文 😀");
  });

  it("leaves .notdef out of the ToUnicode map, so characters no font has don't all copy as the first one", async () => {
    const bytes = await exportPdf(doc(p(text("a★b→c"))), { fonts: { regular: latin } });
    const [font] = embeddedFonts(bytes);
    expect(font!.toUnicode.split("endcodespacerange")[1]).not.toContain("<0000>");
    expect((await readPdf(bytes)).text).not.toContain("★★");
  });

  it("tells which characters no font has, each once, and draws special spaces as plain ones", async () => {
    const told: (readonly string[])[] = [];
    const onCharactersMissing = (characters: readonly string[]) => void told.push(characters);
    const input = doc(h(1, text("Łódź → Ελ")), p(text("Café – “10\u202f€”\u2009!"), text(" → ≤", bold), text("→✓", code)));
    const pdf = await readPdf(await exportPdf(input, { onCharactersMissing }));
    expect(told).toEqual([["Ł", "ź", "→", "Ε", "λ", "≤", "✓"]]);
    expect(pdf.text).toContain("Café – “10 €” !");
    await exportSlidesPdf(input, { onCharactersMissing });
    expect(told[1]).toEqual(told[0]);

    // With fonts of the app's own, only what those lack too.
    await exportPdf(doc(p(text("অ中 → ok"))), { fonts: { regular: latin, fallback: [bengaliAndCjk] }, onCharactersMissing });
    expect(told[2]).toEqual(["→"]);
    await exportPdf(doc(p(text("Grüße, déjà vu"))), { onCharactersMissing });
    expect(told).toHaveLength(3);
  });

  it("titles an outline entry with the heading's own text, even when the heading wraps", async () => {
    const title = "中文".repeat(40);
    const pdf = await readPdf(await exportPdf(doc(h(1, text(title))), { fonts: { regular: latin, fallback: [bengaliAndCjk] } }));
    expect(pdf.pageTexts[0]!.split("\n").length).toBeGreaterThan(1);
    expect(pdf.outline[0]!.title).toBe(title);
  });

  it("fakes bold and italic from the regular font when those styles have no font", async () => {
    const bytes = await exportPdf(doc(p(text("bold", bold))), { fonts: { regular: latin } });
    const content = rawObjects(bytes).find((object) => object.stream && /\bTj\b/.test(new TextDecoder().decode(object.stream)));
    expect(new TextDecoder().decode(content!.stream)).toMatch(/2 Tr BT/);
    expect(embeddedFonts(bytes)).toHaveLength(1);
  });

  it("slants the regular font for italic when no italic font is given", async () => {
    const bytes = await exportPdf(doc(p(text("lean", italic))), { fonts: { regular: latin } });
    const content = rawObjects(bytes).find((object) => object.stream && /\bTj\b/.test(new TextDecoder().decode(object.stream)));
    expect(new TextDecoder().decode(content!.stream)).toMatch(/1 0 0\.2 1 [\d.]+ [\d.]+ Tm/);
  });

  it("uses Courier, in its bold and oblique styles, for code when no mono font is given", async () => {
    const styled = await exportPdf(doc(p(text("b", code, bold), text("i", code, italic))));
    const styledNames = rawObjects(styled).filter((object) => /\/Type \/Font[ >]/.test(object.dict)).map((object) => /\/BaseFont \/(\S+)/.exec(object.dict)![1]);
    expect(styledNames.sort()).toEqual(["Courier-Bold", "Courier-Oblique"]);
    expect(latin1(styled)).not.toContain(" 2 Tr ");

    const bytes = await exportPdf(doc(p(text("a "), text("x", code))), { fonts: { regular: latin } });
    const names = rawObjects(bytes)
      .filter((object) => /\/Type \/Font[ >]/.test(object.dict) && !object.dict.includes("/CIDFontType2"))
      .map((object) => /\/BaseFont \/(\S+)/.exec(object.dict)![1]!.replace(/^[A-Z]{6}\+/, ""));
    expect(names.sort()).toEqual(["Courier", "TestSans"]);
  });

  it("refuses a font whose license forbids embedding", async () => {
    const restricted = buildTestFont({ name: "Restricted", glyphs: asciiGlyphs(), fsType: 0x0002 });
    await expect(exportPdf(doc(p(text("x"))), { fonts: { regular: restricted } })).rejects.toThrow(PdfFontError);
    await expect(exportPdf(doc(p(text("x"))), { fonts: { regular: restricted } })).rejects.toThrow(/does not allow embedding/);
  });

  it("names the option of a font that can't be read", async () => {
    const noTables = new Uint8Array(64);
    noTables.set([0x4f, 0x54, 0x54, 0x4f]);
    await expect(exportPdf(doc(p(text("x"))), { fonts: { bold: noTables } })).rejects.toThrow(/fonts\.bold: missing the 'head' table/);
    await expect(exportPdf(doc(p(text("x"))), { fonts: { fallback: [new Uint8Array(10)] } })).rejects.toThrow(/fonts\.fallback\[0\]/);
    const truncated = latin.slice(0, 200);
    await expect(exportPdf(doc(p(text("x"))), { fonts: { regular: truncated } })).rejects.toThrow(PdfFontError);
  });

  it("refuses a character map that maps more than every code point", () => {
    const overlapping = buildTestFont({ name: "Overlap", glyphs: asciiGlyphs(), cmapGroups: [[0, 0x10ffff, 1], [0, 0x10ffff, 1]] });
    expect(() => parseFont(overlapping, "fonts.regular")).toThrow(/larger than Unicode/);
  });

  it("reads the first font of a collection", () => {
    const collection = new Uint8Array(16 + latin.length);
    const view = new DataView(collection.buffer);
    collection.set([0x74, 0x74, 0x63, 0x66]); // ttcf
    view.setUint32(4, 0x00010000);
    view.setUint32(8, 1);
    view.setUint32(12, 16);
    // Table offsets in a collection count from the start of the file.
    collection.set(latin, 16);
    const tables = new DataView(collection.buffer, 16);
    for (let i = 0; i < tables.getUint16(4); i++) tables.setUint32(12 + i * 16 + 8, tables.getUint32(12 + i * 16 + 8) + 16);
    const font = parseFont(collection, "collection");
    expect(font.postScriptName).toBe("TestSans");
    expect(font.glyphOf(0x41)).toBe(0x41 - 0x20 + 1);
  });
});

const hex4 = (n: number) => n.toString(16).padStart(4, "0").toUpperCase();

/** Glyph ids whose outline data isn't empty, read from the loca table. */
function glyphsWithOutlines(font: Uint8Array): { kept: Set<number>; numGlyphs: number } {
  const view = new DataView(font.buffer, font.byteOffset, font.byteLength);
  let loca = 0;
  let numGlyphs = 0;
  for (let i = 0; i < view.getUint16(4); i++) {
    const at = 12 + i * 16;
    const tag = String.fromCharCode(...font.subarray(at, at + 4));
    if (tag === "loca") loca = view.getUint32(at + 8);
    if (tag === "maxp") numGlyphs = view.getUint16(view.getUint32(at + 8) + 4);
  }
  const kept = new Set<number>();
  for (let glyph = 0; glyph < numGlyphs; glyph++) if (view.getUint32(loca + (glyph + 1) * 4) > view.getUint32(loca + glyph * 4)) kept.add(glyph);
  return { kept, numGlyphs };
}
