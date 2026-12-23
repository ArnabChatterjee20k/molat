// Fonts with PostScript (CFF) outlines: what is embedded, and what pdf.js draws and reads from it.
import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exportPdf } from "../src/index.ts";
import { createPen, runCharString, type Subroutines } from "../src/fonts/charstring.ts";
import { parseFont } from "../src/fonts/opentype.ts";
import { buildCff, charString, dictEntry, readIndexAt, type CharStringToken } from "./cff-builder.ts";
import { buildTestFont } from "./font-builder.ts";
import { doc, p, text } from "./kit.ts";
import { rawObjects, readPdf } from "./read-pdf.ts";

const box = (x: number, y: number, width: number, height: number): CharStringToken[] => [x, y, "rmoveto", width, "hlineto", height, "vlineto", -width, "hlineto"];
const boxPoints = (x: number, y: number, width: number, height: number) => [[x, y], [x + width, y], [x + width, y + height], [x, y + height]];
/** Standard String ids of a few names. */
const sid = { A: 34, B: 35, C: 36, e: 70, acute: 125 };

// Name-keyed. A and C draw their boxes with subroutines, some called from others; B uses none.
const nameKeyed = buildTestFont({
  name: "TestSerif",
  glyphs: [{ chars: "A", advance: 600 }, { chars: "B", advance: 700 }, { chars: "C", advance: 500 }],
  cff: buildCff({
    charStrings: [
      charString("endchar"),
      charString(-50, 10, 20, "rmoveto", 0 - 107, "callsubr", "endchar"),
      charString(50, ...box(30, 0, 640, 710), "endchar"),
      charString(-150, 5, 6, "rmoveto", 2 - 107, "callgsubr"),
    ],
    charset: [sid.A, sid.B, sid.C],
    globalSubrs: [charString(9, "hlineto", "return"), charString(300, "hlineto", 400, "vlineto", "return"), charString(1 - 107, "callgsubr", -300, "hlineto", "endchar")],
    privates: [{ defaultWidth: 500, nominalWidth: 650, subrs: [charString(1 - 107, "callgsubr", 1 - 107, "callsubr", "return"), charString(-300, "hlineto", "return"), charString(1, "hlineto", "return")] }],
  }),
});

// CID-keyed with CIDs unlike the glyph ids, and two font dictionaries whose subroutine 0 differs.
const cidKeyed = buildTestFont({
  name: "TestMincho",
  glyphs: [{ chars: "中", advance: 1000 }, { chars: "文", advance: 900 }, { chars: "字", advance: 800 }, { chars: "x", advance: 400 }],
  cff: buildCff({
    charStrings: [
      charString("endchar"),
      charString(10, 0, "rmoveto", 0 - 107, "callsubr", "endchar"),
      charString(-100, 20, 0, "rmoveto", 0 - 107, "callsubr", "endchar"),
      charString(-200, ...box(1, 2, 3, 4), "endchar"),
      charString(-400, 30, 5, "rmoveto", 0 - 107, "callsubr", "endchar"),
    ],
    charset: [1200, 3400, 5600, 60],
    fontDictOf: [0, 1, 1, 1, 0],
    privates: [
      { defaultWidth: 500, nominalWidth: 800, subrs: [charString(110, "hlineto", 120, "vlineto", -110, "hlineto", "return")] },
      { defaultWidth: 1000, nominalWidth: 1000, subrs: [charString(800, "hlineto", 810, "vlineto", -800, "hlineto", "return")] },
    ],
  }),
});

afterEach(() => vi.restoreAllMocks());

interface DrawnGlyph {
  readonly char: string;
  readonly width: number;
  readonly points: number[][];
}

/** Every glyph pdf.js draws: its text, its width, and its outline's points in 1/1000 em. Fails on any pdf.js warning. */
async function drawnGlyphs(bytes: Uint8Array): Promise<DrawnGlyph[]> {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  const task = getDocument({ data: bytes.slice(), disableFontFace: true, useSystemFonts: false, verbosity: 1 });
  try {
    const page = await (await task.promise).getPage(1);
    const operators = await page.getOperatorList();
    const glyphs: DrawnGlyph[] = [];
    let fontName = "";
    operators.fnArray.forEach((operator, i) => {
      if (operator === OPS.setFont) fontName = operators.argsArray[i][0];
      if (operator !== OPS.showText) return;
      for (const glyph of operators.argsArray[i][0] as { fontChar: string; unicode: string; width: number }[]) {
        const id = `${fontName}_path_${glyph.fontChar}`;
        const path = page.commonObjs.has(id) ? [...(page.commonObjs.get(id) as { path: Iterable<number> }).path] : [];
        glyphs.push({ char: glyph.unicode, width: glyph.width, points: pathPoints(path) });
      }
    });
    expect(warned.mock.calls.filter(([message]) => !/canvas|DOMMatrix|Path2D/i.test(String(message)))).toEqual([]);
    return glyphs;
  } finally {
    await task.destroy();
  }
}

/** pdf.js paths are a list of moveTo (0), lineTo (1) and curveTo (2) with their points, and closePath (4). */
function pathPoints(path: readonly number[]): number[][] {
  const outlines: number[][][] = [];
  for (let i = 0; i < path.length; ) {
    const operator = path[i++]!;
    if (operator === 0) outlines.push([]);
    for (let pairs = operator === 2 ? 3 : operator === 4 ? 0 : 1; pairs > 0; pairs--) outlines.at(-1)!.push([Math.round(path[i++]! * 1000), Math.round(path[i++]! * 1000)]);
  }
  // Closing an outline may draw back to its start.
  return outlines.flatMap((points) => (points.length > 1 && String(points.at(-1)) === String(points[0]) ? points.slice(0, -1) : points));
}

const exported = (font: Uint8Array, value: string) => exportPdf(doc(p(text(value))), { fonts: { regular: font } });

/** The font objects of a PDF with one embedded CFF font, and the parts of its font program. */
function embeddedCff(bytes: Uint8Array) {
  const objects = rawObjects(bytes);
  const cidFont = objects.find((object) => object.dict.includes("/Subtype /CIDFontType0 "))!.dict;
  const descriptor = objects.find((object) => object.dict.includes("/Type /FontDescriptor"))!.dict;
  const file = objects.find((object) => object.id === Number(/\/FontFile3 (\d+) 0 R/.exec(descriptor)![1]))!;
  return { cidFont, descriptor, fileDict: file.dict, ...cffParts(file.stream!) };
}

function cffParts(cff: Uint8Array) {
  const top = readIndexAt(cff, readIndexAt(cff, 4).end);
  const strings = readIndexAt(cff, top.end);
  const globals = readIndexAt(cff, strings.end);
  // Offsets are written as five-byte numbers: 29 and four bytes, before the operator.
  const dict = Buffer.from(top.objects[0]!);
  const offsetOf = (...operator: number[]) => dict.readInt32BE(dict.lastIndexOf(Uint8Array.from(operator)) - 4);
  const charStrings = readIndexAt(cff, offsetOf(17)).objects;
  const charset = Buffer.from(cff.subarray(offsetOf(15)));
  const cids = [0, ...charStrings.slice(1).map((_, i) => charset.readUInt16BE(1 + i * 2))];
  const fontDicts = readIndexAt(cff, offsetOf(12, 36)).objects;
  return { program: cff, topDict: top.objects[0]!, globals: globals.objects, charStrings, cids, fontDicts };
}

describe("fonts with CFF outlines", () => {
  it("embeds a name-keyed font as a CID-keyed subset with only the glyphs and subroutines that are drawn", async () => {
    const bytes = await exported(nameKeyed, "CAC");
    const font = embeddedCff(bytes);
    expect(font.cidFont).not.toContain("CIDToGIDMap");
    expect(font.cidFont).toContain("/W [1 [600] 3 [500]]");
    const names = rawObjects(bytes).flatMap((object) => /\/(?:BaseFont|FontName) \/([A-Z]{6}\+\S+)/.exec(object.dict)?.[1] ?? []);
    expect(names.map((name) => name.slice(7)).sort()).toEqual(["TestSerif", "TestSerif", "TestSerif-Identity-H"]);
    expect(font.descriptor).not.toContain("/FontFile2");
    expect(font.fileDict).toContain("/Subtype /CIDFontType0C");
    expect([...font.topDict.slice(0, 17)]).toEqual([...dictEntry([12, 30], 391, 392, 0)]);
    // CIDs are the original glyph ids. B (2) is gone.
    expect(font.cids).toEqual([0, 1, 3]);
    // Subroutines keep their numbers; global 0 and local 2 are never called.
    expect(font.globals.map((subroutine) => subroutine.length > 0)).toEqual([false, true, true]);

    expect((await readPdf(bytes)).text).toBe("CAC");
    const c = { char: "C", width: 500, points: boxPoints(5, 6, 300, 400) };
    expect(await drawnGlyphs(bytes)).toEqual([c, { char: "A", width: 600, points: boxPoints(10, 20, 300, 400) }, c]);
  });

  it("drops subroutines altogether when no drawn glyph calls one", async () => {
    const bytes = await exported(nameKeyed, "B");
    const font = embeddedCff(bytes);
    expect(font.globals).toEqual([]);
    expect(await drawnGlyphs(bytes)).toEqual([{ char: "B", width: 700, points: boxPoints(30, 0, 640, 710) }]);
  });

  it("embeds a CID-keyed font, keeping each glyph with its own font dictionary", async () => {
    const bytes = await exported(cidKeyed, "中x文");
    const font = embeddedCff(bytes);
    expect(font.cids).toEqual([0, 1, 2, 4]);
    expect(font.fontDicts).toHaveLength(2);
    expect(font.cidFont).toContain("/W [1 [1000 900] 4 [400]]");
    expect((await readPdf(bytes)).text).toBe("中x文");
    expect(await drawnGlyphs(bytes)).toEqual([
      { char: "中", width: 1000, points: boxPoints(10, 0, 800, 810) },
      { char: "x", width: 400, points: boxPoints(30, 5, 110, 120) },
      { char: "文", width: 900, points: boxPoints(20, 0, 800, 810) },
    ]);
  });

  it("leaves out font dictionaries no drawn glyph uses", async () => {
    const bytes = await exported(cidKeyed, "x");
    expect(embeddedCff(bytes).fontDicts).toHaveLength(1);
    expect(await drawnGlyphs(bytes)).toEqual([{ char: "x", width: 400, points: boxPoints(30, 5, 110, 120) }]);
  });

  it("draws an accented glyph made of two others, whether or not those are drawn too", async () => {
    // Every path operator, hints and subroutines, so the redrawn outline can be compared with the font's own.
    const e: CharStringToken[] = [
      40, 0, 20, 100, 20, "hstemhm", 5, 20, 100, 20, "hintmask", { raw: [0b11110000] },
      50, 60, "rmoveto", 10, 20, 30, 40, "rlineto", 5, 6, 7, "hlineto", 8, 9, "vlineto", 1, 2, 3, 4, 5, 6, "rrcurveto",
      1, 2, 3, 4, 5, 6, 7, 8, "rcurveline", 7, 8, 1, 2, 3, 4, 5, 6, "rlinecurve", 9, 1, 2, 3, 4, 5, 6, 7, 8, "vvcurveto", 9, 1, 2, 3, 4, 5, 6, 7, 8, "hhcurveto",
      { raw: [19, 0b10100000] }, -300, "vmoveto", 1, 2, 3, 4, 5, 6, 7, 8, 9, "vhcurveto", 1, 2, 3, 4, 5, 6, 7, 8, 9, "hvcurveto", 1, 2, 3, 4, "hvcurveto",
      33, "hmoveto", 1, 2, 3, 4, 5, 6, 7, "hflex", 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 50, "flex", 1, 2, 3, 4, 5, 6, 7, 8, 9, "hflex1",
      // pdf.js doesn't bring flex1 back to its starting height, so this one ends there by itself.
      1, 2, 3, 4, 5, 6, 7, -8, 9, -4, 11, "flex1", 0.5, 1.25, "rlineto", -107, "callsubr", "endchar",
    ];
    const accented = buildTestFont({
      name: "TestAccents",
      glyphs: [{ chars: "e", advance: 540 }, { chars: "´", advance: 300 }, { chars: "é", advance: 560 }],
      cff: buildCff({
        charStrings: [charString("endchar"), charString(...e), charString(...box(10, 500, 60, 70), "endchar"), charString(60, 130, 40, 101, 194, "endchar")],
        charset: [sid.e, sid.acute, 200],
        privates: [{ defaultWidth: 300, nominalWidth: 500, subrs: [charString(400, 1, "rlineto", "return")] }],
      }),
    });
    const together = await exported(accented, "e´é");
    expect((await readPdf(together)).text).toBe("e´é");
    const [base, accent, both] = await drawnGlyphs(together);
    expect(base!.points.length).toBeGreaterThan(60);
    expect(both!.width).toBe(560);
    expect(both!.points).toEqual([...base!.points, ...accent!.points.map(([x, y]) => [x! + 130, y! + 40])]);

    const alone = await exported(accented, "é");
    expect(embeddedCff(alone).cids).toEqual([0, 3]);
    expect(await drawnGlyphs(alone)).toEqual([both]);
  });

  it("keeps the font matrix of a font with 2048 units per em", async () => {
    // 1/2048 as a real number: "0.00048828125".
    const unit = [30, 0x0a, 0x00, 0x04, 0x88, 0x28, 0x12, 0x5f];
    const topDict = Uint8Array.from([...unit, 139, 139, ...unit, 139, 139, 12, 7]);
    const font = buildTestFont({
      name: "TestLarge",
      unitsPerEm: 2048,
      glyphs: [{ chars: "A", advance: 1024 }],
      cff: buildCff({ charStrings: [charString("endchar"), charString(...box(0, 0, 1024, 512), "endchar")], charset: [sid.A], privates: [{ defaultWidth: 1024 }], topDict }),
    });
    const bytes = await exported(font, "A");
    expect(embeddedCff(bytes).cidFont).toContain("/W [1 [500]]");
    // pdf.js gives this width in the font's own units.
    expect(await drawnGlyphs(bytes)).toEqual([{ char: "A", width: 1024, points: boxPoints(0, 0, 500, 250) }]);
  });

  it("embeds three glyphs of a 65,535-glyph font in a few kilobytes", async () => {
    const numGlyphs = 65_535;
    const blank = charString(...box(0, 0, 900, 900), "endchar");
    const glyphs = Array.from({ length: numGlyphs - 1 }, (_, i) => ({ chars: i < 20_000 ? String.fromCodePoint(0x4e00 + i) : "", advance: 1000 }));
    const subrs = Array.from({ length: 2000 }, () => charString(1, "hlineto", "return"));
    const font = buildTestFont({
      name: "TestHuge",
      glyphs,
      cff: buildCff({
        charStrings: Array.from({ length: numGlyphs }, (_, i) => (i === 3 ? charString(5, 5, "rmoveto", 1999 - 1131, "callsubr", 5, "vlineto", "endchar") : blank)),
        charset: Array.from({ length: numGlyphs - 1 }, (_, i) => i + 1),
        fontDictOf: Array.from({ length: numGlyphs }, () => 0),
        privates: [{ defaultWidth: 1000, subrs }],
      }),
    });
    expect(font.length).toBeGreaterThan(1_000_000);
    const bytes = await exported(font, "一丁丂");
    expect(bytes.length).toBeLessThan(5_000);
    expect((await readPdf(bytes)).text).toBe("一丁丂");
    expect((await drawnGlyphs(bytes)).at(-1)!.points).toEqual([[5, 5], [6, 5], [6, 10]]);
  });

  it("says what to use instead of a variable font with CFF2 outlines", async () => {
    const variable = nameKeyed.slice();
    const at = 12 + 16 * [...Array(20).keys()].find((i) => String.fromCharCode(...variable.subarray(12 + i * 16, 16 + i * 16)) === "CFF ")!;
    variable[at + 3] = 0x32; // "CFF2"
    await expect(exportPdf(doc(p(text("A"))), { fonts: { bold: variable } })).rejects.toThrow(/fonts\.bold: variable fonts with PostScript \(CFF2\) outlines aren't supported; use a static version/);
  });

  it("embeds the first font of an .otc collection", async () => {
    const collection = new Uint8Array(16 + nameKeyed.length);
    collection.set([0x74, 0x74, 0x63, 0x66, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 16]);
    collection.set(nameKeyed, 16);
    const tables = new DataView(collection.buffer, 16);
    for (let i = 0; i < tables.getUint16(4); i++) tables.setUint32(20 + i * 16, tables.getUint32(20 + i * 16) + 16);
    expect(parseFont(collection, "collection").outlines).toBe("cff");
    expect((await drawnGlyphs(await exported(collection, "B")))[0]!.points).toEqual(boxPoints(30, 0, 640, 710));
  });
});

describe("charstring arithmetic", () => {
  const none: Subroutines = { offsets: new Uint32Array(1), called: new Set() };
  const redrawn = (...tokens: CharStringToken[]) => {
    const bytes = charString(...tokens);
    const pen = createPen(undefined, () => {});
    runCharString({ bytes, start: 0, end: bytes.length, global: none, local: none }, () => {}, pen);
    return pen.charString();
  };
  it.each<[string, CharStringToken[], [number, number]]>([
    ["add, sub", [3, 4, "add", 10, 4, "sub"], [7, 6]],
    ["mul, div, neg", [3, 4, "mul", 10, 4, "div", "neg"], [12, -2.5]],
    ["dup, exch, drop", [5, "dup", 6, "exch", "drop", "exch", "drop", 9], [6, 9]],
    ["put, get", [42, 3, "put", 3, "get", 1], [42, 1]],
    ["index", [7, 8, 1, "index", "exch", "drop"], [7, 7]],
    ["roll up", [1, 2, 3, 3, 1, "roll", "drop"], [3, 1]],
    ["roll down", [1, 2, 3, 3, -1, "roll", "drop"], [2, 3]],
  ])("computes %s", (_, tokens, [dx, dy]) => {
    expect(redrawn(...tokens, "rmoveto", "endchar")).toEqual(charString(dx, dy, "rmoveto", "endchar"));
  });

  it("ends flex1 level with where it started, across or down", () => {
    expect(redrawn(1, 0, 30, 4, 5, 6, 7, 8, 9, 10, 11, "flex1", "endchar")).toEqual(charString(1, 0, 30, 4, 5, 6, "rrcurveto", 7, 8, 9, 10, 11, -28, "rrcurveto", "endchar"));
    expect(redrawn(1, 20, 3, 4, 5, 6, 7, 8, 9, 10, 11, "flex1", "endchar")).toEqual(charString(1, 20, 3, 4, 5, 6, "rrcurveto", 7, 8, 9, 10, -25, 11, "rrcurveto", "endchar"));
  });
});
