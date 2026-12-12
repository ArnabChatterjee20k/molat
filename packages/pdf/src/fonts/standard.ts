// The PDF standard fonts Helvetica and Courier, used when the app gives no font (or as a last resort for a character).
// They hold only the WinAnsi character set (Western European), and every viewer has them, so nothing is embedded.

/** Code points of WinAnsiEncoding bytes 0x80–0x9F; 0x20–0x7E and 0xA0–0xFF are the same as Unicode. */
const winAnsiHigh: Readonly<Record<number, number>> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
  0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

/** The WinAnsi byte for a code point, or undefined when WinAnsi has no such character. */
export function winAnsiByte(codePoint: number): number | undefined {
  if ((codePoint >= 0x20 && codePoint <= 0x7e) || (codePoint >= 0xa0 && codePoint <= 0xff)) return codePoint;
  return winAnsiHigh[codePoint];
}

// Advance widths of printable ASCII (0x20–0x7E) in 1/1000 em, from the Adobe font metrics.
const helveticaAscii = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556,
  556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
const helveticaBoldAscii = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611,
  611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

/** Widths of WinAnsi characters that aren't plain ASCII or an accented ASCII letter: [regular, bold]. */
const helveticaSymbols: Readonly<Record<number, readonly [number, number]>> = {
  0xa0: [278, 278], 0xa1: [333, 333], 0xa2: [556, 556], 0xa3: [556, 556], 0xa4: [556, 556], 0xa5: [556, 556],
  0xa6: [260, 280], 0xa7: [556, 556], 0xa8: [333, 333], 0xa9: [737, 737], 0xaa: [370, 370], 0xab: [556, 556],
  0xac: [584, 584], 0xad: [333, 333], 0xae: [737, 737], 0xaf: [333, 333], 0xb0: [400, 400], 0xb1: [584, 584],
  0xb2: [333, 333], 0xb3: [333, 333], 0xb4: [333, 333], 0xb5: [556, 611], 0xb6: [537, 556], 0xb7: [278, 278],
  0xb8: [333, 333], 0xb9: [333, 333], 0xba: [365, 365], 0xbb: [556, 556], 0xbc: [834, 834], 0xbd: [834, 834],
  0xbe: [834, 834], 0xbf: [611, 611], 0xc6: [1000, 1000], 0xd0: [722, 722], 0xd7: [584, 584], 0xd8: [778, 778],
  0xde: [667, 667], 0xdf: [611, 611], 0xe6: [889, 889], 0xf0: [556, 611], 0xf7: [584, 584], 0xf8: [611, 611],
  0xfe: [556, 611], 0x20ac: [556, 556], 0x201a: [222, 278], 0x0192: [556, 556], 0x201e: [333, 500], 0x2026: [1000, 1000],
  0x2020: [556, 556], 0x2021: [556, 556], 0x02c6: [333, 333], 0x2030: [1000, 1000], 0x2039: [333, 333], 0x0152: [1000, 1000],
  0x2018: [222, 278], 0x2019: [222, 278], 0x201c: [333, 500], 0x201d: [333, 500], 0x2022: [350, 350], 0x2013: [556, 556],
  0x2014: [1000, 1000], 0x02dc: [333, 333], 0x2122: [1000, 1000], 0x203a: [333, 333], 0x0153: [944, 944],
};

export type StandardFontName = "Helvetica" | "Helvetica-Bold" | "Helvetica-Oblique" | "Helvetica-BoldOblique" | "Courier";

/** Advance width in 1/1000 em of a WinAnsi character in a standard font. */
export function standardWidth(font: StandardFontName, codePoint: number): number {
  if (font === "Courier") return 600;
  const isBold = font === "Helvetica-Bold" || font === "Helvetica-BoldOblique";
  const ascii = isBold ? helveticaBoldAscii : helveticaAscii;
  if (codePoint >= 0x20 && codePoint <= 0x7e) return ascii[codePoint - 0x20]!;
  const symbol = helveticaSymbols[codePoint];
  if (symbol) return symbol[isBold ? 1 : 0];
  // Accented letters (À, é, Š, Ÿ…) are as wide as their base letter.
  const base = String.fromCodePoint(codePoint).normalize("NFD").codePointAt(0)!;
  if (base >= 0x20 && base <= 0x7e) return ascii[base - 0x20]!;
  return 556;
}

export const standardMetrics = {
  Helvetica: { ascent: 718, descent: -207 },
  Courier: { ascent: 629, descent: -157 },
} as const;
