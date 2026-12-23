// Font objects: a standard font by name, or an embedded subset with widths and a ToUnicode map.
import { pictureAdvance, pictureDescent, pictureHeight, type EmbeddedFace, type Face, type PictureFace } from "../fonts/faces.ts";
import type { PdfImage } from "../image.ts";
import { deflate } from "../flate.ts";
import { latin1, name, num, ref, type PdfFile } from "./syntax.ts";

/** Writes the font objects of every face that drew something. Returns resource name → font object id. */
export async function writeFonts(file: PdfFile, faces: readonly Face[], writeImage: (image: PdfImage) => Promise<number>): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  for (const face of faces) {
    if (face.kind === "standard") {
      if (!face.isUsed) continue;
      ids.set(face.resourceName, file.add(`<</Type /Font /Subtype /Type1 /BaseFont ${name(face.baseFont)} /Encoding /WinAnsiEncoding>>`));
    } else if (face.kind === "pictures") {
      if (face.used.size > 0) ids.set(face.resourceName, await writePictures(file, face, writeImage));
    } else if (face.usedGlyphs.size > 0) {
      ids.set(face.resourceName, await writeEmbedded(file, face));
    }
  }
  return ids;
}

/** Width of an "m" in a typical font, in thousandths of the text size. */
const letterMWidth = 600;

/** A Type 3 font, whose glyphs are drawings: here one image each. To a reader they are text like any other. */
async function writePictures(file: PdfFile, face: PictureFace, writeImage: (image: PdfImage) => Promise<number>): Promise<number> {
  const codes = [...face.used].sort((a, b) => a - b);
  const texts = new Map<number, string>();
  let images = "";
  let glyphs = "";
  let widest = 0;
  for (const code of codes) {
    const picture = face.pictures[code - 1]!;
    const width = pictureAdvance(picture);
    widest = Math.max(widest, width);
    texts.set(code, picture.text);
    images += ` /P${code} ${ref(await writeImage(picture.image))}`;
    const glyph = file.allocate();
    file.setStream(glyph, "", latin1(`${num(width)} 0 d0 ${num(width)} 0 0 ${pictureHeight} 0 ${-pictureDescent} cm /P${code} Do`));
    glyphs += ` /p${code} ${ref(glyph)}`;
  }
  // Never shown. Poppler takes a Type 3 font's text size from the width of its "m", or else of its first character,
  // and with a size too large it puts the text around a picture in another order.
  const letterM = file.allocate();
  file.setStream(letterM, "", latin1(`${letterMWidth} 0 d0`));
  const last = codes[codes.length - 1]!;
  const widths = Array.from({ length: last }, (_, i) => (face.used.has(i + 1) ? num(pictureAdvance(face.pictures[i]!)) : "0"));
  const box = `[0 ${-pictureDescent} ${num(widest)} ${pictureHeight - pictureDescent}]`;
  const descriptor = file.add(`<</Type /FontDescriptor /FontName /MolatEmoji /Flags 4 /FontBBox ${box} /ItalicAngle 0 /Ascent ${pictureHeight - pictureDescent} /Descent ${-pictureDescent} /StemV 0>>`);
  const toUnicode = file.allocate();
  file.setStream(toUnicode, " /Filter /FlateDecode", await deflate(latin1(toUnicodeCMap(texts, 1))));
  return file.add(
    `<</Type /Font /Subtype /Type3 /Name ${name(face.resourceName)} /FontBBox ${box} /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs <</m ${ref(letterM)}${glyphs}>>` +
      ` /Encoding <</Type /Encoding /Differences [0 /m ${codes.map((code) => `${code} /p${code}`).join(" ")}]>> /FirstChar 0 /LastChar ${last} /Widths [${letterMWidth} ${widths.join(" ")}]` +
      ` /Resources <</XObject <<${images}>>>> /FontDescriptor ${ref(descriptor)} /ToUnicode ${ref(toUnicode)}>>`,
  );
}

async function writeEmbedded(file: PdfFile, face: EmbeddedFace): Promise<number> {
  const { font, usedGlyphs } = face;
  const glyphs = [...usedGlyphs.keys()].sort((a, b) => a - b);
  const baseFont = `${subsetTag(font.postScriptName, glyphs)}+${font.postScriptName}`;
  const scale = 1000 / font.unitsPerEm;

  const isCff = font.outlines === "cff";
  const program = font.subset(glyphs);
  const fontFile = file.allocate();
  // A bare CFF font is the smallest form and, since PDF 1.3, the one readers have handled longest.
  file.setStream(fontFile, `${isCff ? " /Subtype /CIDFontType0C" : ` /Length1 ${program.length}`} /Filter /FlateDecode`, await deflate(program));

  let flags = 4; // symbolic: glyphs are chosen by id, not by a standard encoding
  if (font.isFixedPitch) flags |= 1;
  if (font.italicAngle !== 0) flags |= 64;
  const descriptor = file.add(
    `<</Type /FontDescriptor /FontName ${name(baseFont)} /Flags ${flags}` +
      ` /FontBBox [${font.bbox.map((v) => num(v * scale)).join(" ")}] /ItalicAngle ${num(font.italicAngle)}` +
      ` /Ascent ${num(font.ascent * scale)} /Descent ${num(font.descent * scale)} /CapHeight ${num(font.capHeight * scale)}` +
      ` /StemV 80 /${isCff ? "FontFile3" : "FontFile2"} ${ref(fontFile)}>>`,
  );

  // Widths of consecutive glyph ids share one array: [first [w w w] first [w] …].
  let widths = "";
  for (let i = 0; i < glyphs.length; ) {
    let j = i;
    const run: string[] = [];
    while (j < glyphs.length && glyphs[j] === glyphs[i]! + (j - i)) run.push(num(font.advanceOf(glyphs[j++]!) * scale));
    widths += `${glyphs[i]} [${run.join(" ")}] `;
    i = j;
  }
  const cidFont = file.add(
    `<</Type /Font /Subtype /${isCff ? "CIDFontType0" : "CIDFontType2"} /BaseFont ${name(baseFont)}` +
      ` /CIDSystemInfo <</Registry (Adobe) /Ordering (Identity) /Supplement 0>> /FontDescriptor ${ref(descriptor)}` +
      ` /DW ${num(font.advanceOf(0) * scale)} /W [${widths.trim()}]${isCff ? "" : " /CIDToGIDMap /Identity"}>>`,
  );

  const toUnicode = file.allocate();
  file.setStream(toUnicode, " /Filter /FlateDecode", await deflate(latin1(toUnicodeCMap(usedGlyphs))));

  // The PDF standard names a Type 0 font over CFF outlines after its character map too.
  return file.add(
    `<</Type /Font /Subtype /Type0 /BaseFont ${name(isCff ? `${baseFont}-Identity-H` : baseFont)} /Encoding /Identity-H` +
      ` /DescendantFonts [${ref(cidFont)}] /ToUnicode ${ref(toUnicode)}>>`,
  );
}

/** Six capital letters naming this subset, the same for the same font and glyphs. */
function subsetTag(fontName: string, glyphs: readonly number[]): string {
  let hash = 0x811c9dc5;
  const mix = (value: number) => {
    hash ^= value;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  };
  for (let i = 0; i < fontName.length; i++) mix(fontName.charCodeAt(i));
  for (const glyph of glyphs) mix(glyph);
  let tag = "";
  for (let i = 0; i < 6; i++) {
    tag += String.fromCharCode(65 + (hash % 26));
    hash = Math.floor(hash / 26) + Math.imul(i + 1, 7919);
  }
  return tag;
}

/** Maps each glyph id, written in `idBytes` bytes, back to the text it shows, so text can be copied and searched. */
function toUnicodeCMap(usedGlyphs: ReadonlyMap<number, string>, idBytes: 1 | 2 = 2): string {
  const entries = [...usedGlyphs].filter(([, text]) => text !== "").sort(([a], [b]) => a - b);
  const hex4 = (n: number) => n.toString(16).padStart(4, "0").toUpperCase();
  let body = "";
  // A bfchar section holds at most 100 entries.
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    body += `${chunk.length} beginbfchar\n`;
    for (const [glyph, text] of chunk) {
      let utf16 = "";
      for (let c = 0; c < text.length; c++) utf16 += hex4(text.charCodeAt(c));
      body += `<${hex4(glyph).slice(-2 * idBytes)}> <${utf16}>\n`;
    }
    body += "endbfchar\n";
  }
  return (
    "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n" +
    "/CIDSystemInfo <</Registry (Adobe) /Ordering (UCS) /Supplement 0>> def\n" +
    "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n" +
    `1 begincodespacerange\n<${"00".repeat(idBytes)}> <${"FF".repeat(idBytes)}>\nendcodespacerange\n` +
    body +
    "endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n"
  );
}
