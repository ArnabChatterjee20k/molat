// Picking a font for each character: the app's fonts first, then its fallbacks, then the PDF standard fonts.
import { parseTrueType, type TrueTypeFont } from "./truetype.ts";
import { standardMetrics, standardWidth, winAnsiByte, type StandardFontName } from "./standard.ts";

/** Font files (TrueType outlines, .ttf/.otf/.ttc) for each text style. Every one is optional. */
export interface PdfFonts {
  readonly regular?: Uint8Array;
  readonly bold?: Uint8Array;
  readonly italic?: Uint8Array;
  readonly boldItalic?: Uint8Array;
  /** Code blocks and inline code. */
  readonly mono?: Uint8Array;
  /** Tried in order for characters the style's own font lacks, e.g. a Bengali or CJK font. */
  readonly fallback?: readonly Uint8Array[];
}

/** One font as a PDF resource. Records which characters were drawn so only those are embedded. */
export type Face = EmbeddedFace | StandardFace;

export interface EmbeddedFace {
  readonly kind: "embedded";
  readonly resourceName: string;
  readonly font: TrueTypeFont;
  /** Glyph id → the text it stands for, for the ToUnicode map. */
  readonly usedGlyphs: Map<number, string>;
}

export interface StandardFace {
  readonly kind: "standard";
  readonly resourceName: string;
  readonly baseFont: StandardFontName;
  isUsed: boolean;
}

/** A face plus how to draw it when the style's own font is missing: thicker strokes for bold, slanted for italic. */
export interface FaceChoice {
  readonly face: Face;
  readonly fakeBold: boolean;
  readonly fakeItalic: boolean;
}

export interface TextStyle {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly mono: boolean;
}

export interface FontSet {
  /** The face that draws `codePoint` in `style`. Always returns one: the last resort draws a missing-glyph box or "?". */
  pick(style: TextStyle, codePoint: number): FaceChoice;
  /** Every face, in the order resources are named. */
  readonly faces: readonly Face[];
}

export function hasGlyph(face: Face, codePoint: number): boolean {
  return face.kind === "embedded" ? face.font.glyphOf(codePoint) !== 0 : winAnsiByte(codePoint) !== undefined;
}

/** Advance width in 1/1000 em. */
export function advanceOf(face: Face, codePoint: number): number {
  if (face.kind === "standard") return standardWidth(face.baseFont, winAnsiByte(codePoint) === undefined ? 0x3f : codePoint);
  const glyph = face.font.glyphOf(codePoint);
  return (face.font.advanceOf(glyph) * 1000) / face.font.unitsPerEm;
}

/** Ascent and descent in 1/1000 em (descent is negative). */
export function verticalMetricsOf(face: Face): { ascent: number; descent: number } {
  if (face.kind === "standard") return face.baseFont === "Courier" ? standardMetrics.Courier : standardMetrics.Helvetica;
  const scale = 1000 / face.font.unitsPerEm;
  return { ascent: face.font.ascent * scale, descent: face.font.descent * scale };
}

/** The string operand that shows `text` in `face`, as PDF hex, and records the glyphs as used. */
export function encodeText(face: Face, text: string): string {
  let hex = "";
  if (face.kind === "standard") {
    face.isUsed = true;
    for (const char of text) hex += hex2(winAnsiByte(char.codePointAt(0)!) ?? 0x3f);
    return hex;
  }
  for (const char of text) {
    const glyph = face.font.glyphOf(char.codePointAt(0)!);
    if (!face.usedGlyphs.has(glyph)) face.usedGlyphs.set(glyph, char);
    hex += hex2(glyph >> 8) + hex2(glyph & 0xff);
  }
  return hex;
}

const hex2 = (n: number) => n.toString(16).padStart(2, "0");

type Slot = "regular" | "bold" | "italic" | "boldItalic" | "mono";

export function createFontSet(fonts: PdfFonts = {}): FontSet {
  const faces: Face[] = [];
  const nextName = () => `F${faces.length + 1}`;
  const embedded = new Map<Uint8Array, EmbeddedFace>();
  const embed = (bytes: Uint8Array, label: string): EmbeddedFace => {
    let face = embedded.get(bytes);
    if (!face) {
      face = { kind: "embedded", resourceName: nextName(), font: parseTrueType(bytes, label), usedGlyphs: new Map() };
      embedded.set(bytes, face);
      faces.push(face);
    }
    return face;
  };
  // Parse every font up front, so a bad file fails the export before any layout work.
  const slots: Partial<Record<Slot, EmbeddedFace>> = {};
  for (const slot of ["regular", "bold", "italic", "boldItalic", "mono"] as const) {
    const bytes = fonts[slot];
    if (bytes) slots[slot] = embed(bytes, `fonts.${slot}`);
  }
  const fallbacks = (fonts.fallback ?? []).map((bytes, index) => embed(bytes, `fonts.fallback[${index}]`));

  const standard = new Map<StandardFontName, StandardFace>();
  const standardFace = (baseFont: StandardFontName): StandardFace => {
    let face = standard.get(baseFont);
    if (!face) {
      face = { kind: "standard", resourceName: nextName(), baseFont, isUsed: false };
      standard.set(baseFont, face);
      faces.push(face);
    }
    return face;
  };

  const chains = new Map<string, FaceChoice[]>();
  const chainFor = (style: TextStyle): FaceChoice[] => {
    const key = `${+style.bold}${+style.italic}${+style.mono}`;
    let chain = chains.get(key);
    if (chain) return chain;
    chain = [];
    // A face given for exactly this style needs no faking; any other face fakes what it lacks.
    const add = (face: Face | undefined, isBold: boolean, isItalic: boolean) => {
      if (face) chain!.push({ face, fakeBold: style.bold && !isBold, fakeItalic: style.italic && !isItalic });
    };
    if (style.mono) {
      add(slots.mono, false, false);
      add(standardFace("Courier"), false, false);
    } else {
      if (style.bold && style.italic) {
        add(slots.boldItalic, true, true);
        add(slots.bold, true, false);
        add(slots.italic, false, true);
      } else if (style.bold) add(slots.bold, true, false);
      else if (style.italic) add(slots.italic, false, true);
      add(slots.regular, false, false);
    }
    for (const face of fallbacks) add(face, false, false);
    if (style.mono) add(slots.regular, false, false);
    else {
      const name: StandardFontName =
        style.bold && style.italic ? "Helvetica-BoldOblique" : style.bold ? "Helvetica-Bold" : style.italic ? "Helvetica-Oblique" : "Helvetica";
      add(standardFace(name), style.bold, style.italic);
    }
    chains.set(key, chain);
    return chain;
  };

  const picks = new Map<string, FaceChoice>();
  return {
    faces,
    pick(style, codePoint) {
      const key = `${+style.bold}${+style.italic}${+style.mono}:${codePoint}`;
      let choice = picks.get(key);
      if (!choice) {
        const chain = chainFor(style);
        choice = chain.find((entry) => hasGlyph(entry.face, codePoint)) ?? chain[0]!;
        picks.set(key, choice);
      }
      return choice;
    },
  };
}
