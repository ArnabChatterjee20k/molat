// Picking a font for each character: the app's fonts first, then its fallbacks, then the PDF standard fonts.
import type { PdfImage } from "../image.ts";
import { parseFont, type OpenTypeFont } from "./opentype.ts";
import { standardWidth, winAnsiByte, type StandardFontName } from "./standard.ts";

/**
 * Font files (.ttf, .otf, or the first font of a .ttc or .otc) for each text style, with TrueType or PostScript (CFF)
 * outlines. Variable fonts with PostScript outlines (CFF2) are refused. Every one is optional.
 */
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
export type Face = EmbeddedFace | StandardFace | PictureFace;

export interface EmbeddedFace {
  readonly kind: "embedded";
  readonly resourceName: string;
  readonly font: OpenTypeFont;
  /** Glyph id → the text it stands for, for the ToUnicode map ("" for .notdef, which is left out of it). */
  readonly usedGlyphs: Map<number, string>;
  /** See `FontSet.missing`. */
  readonly missing: Set<string>;
}

export interface StandardFace {
  readonly kind: "standard";
  readonly resourceName: string;
  readonly baseFont: StandardFontName;
  isUsed: boolean;
  /** See `FontSet.missing`. */
  readonly missing: Set<string>;
}

/** A picture that stands for a piece of text, such as an emoji. */
export interface GlyphPicture {
  readonly text: string;
  readonly image: PdfImage;
}

/** A font of up to 255 pictures. In text set in it, each picture is the character of its number, counting from 1. */
export interface PictureFace {
  readonly kind: "pictures";
  readonly resourceName: string;
  readonly pictures: readonly GlyphPicture[];
  /** The numbers of the pictures that were drawn. */
  readonly used: Set<number>;
}

/** Height of a picture, and how far of it is below the baseline, in 1/1000 em. */
export const pictureHeight = 1150;
export const pictureDescent = 220;

/** Width of a picture in 1/1000 em, with its own proportions. */
export const pictureAdvance = ({ image }: GlyphPicture): number => (pictureHeight * image.width) / image.height;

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
  /**
   * Picks faces for one style: the returned function gives the face that draws a code point and its advance width in
   * 1/1000 em. Always returns a face: the last resort draws a missing-glyph box or "?".
   */
  pickerFor(style: TextStyle): (codePoint: number) => { readonly choice: FaceChoice; readonly advance: number };
  /** Whether any of the app's fonts, or any font at all, has a glyph for the code point. */
  hasAppGlyph(codePoint: number): boolean;
  hasGlyph(codePoint: number): boolean;
  /** Pictures to draw their text with from now on. */
  addPictures(pictures: readonly GlyphPicture[]): void;
  readonly hasPictures: boolean;
  /** The picture for exactly this text: the character it is in its face, that face, and its width in 1/1000 em. */
  pictureOf(text: string): { readonly char: string; readonly choice: FaceChoice; readonly advance: number } | undefined;
  /** Every face, in the order resources are named. */
  readonly faces: readonly Face[];
  /** The characters drawn so far as "?" or a box because no font has them, in the order they were drawn. */
  readonly missing: ReadonlySet<string>;
}

export function hasGlyph(face: EmbeddedFace | StandardFace, codePoint: number): boolean {
  return face.kind === "embedded" ? face.font.glyphOf(codePoint) !== 0 : winAnsiByte(codePoint) !== undefined;
}

/** Advance width in 1/1000 em. */
export function advanceOf(face: EmbeddedFace | StandardFace, codePoint: number): number {
  if (face.kind === "standard") return standardWidth(face.baseFont, winAnsiByte(codePoint) === undefined ? 0x3f : codePoint);
  const glyph = face.font.glyphOf(codePoint);
  return (face.font.advanceOf(glyph) * 1000) / face.font.unitsPerEm;
}

/** The string operand that shows `text` in `face`, as PDF hex, and records the glyphs as used. */
export function encodeText(face: Face, text: string): string {
  let hex = "";
  if (face.kind === "pictures") {
    for (let i = 0; i < text.length; i++) {
      face.used.add(text.charCodeAt(i));
      hex += hex2(text.charCodeAt(i));
    }
    return hex;
  }
  if (face.kind === "standard") {
    face.isUsed = true;
    for (const char of text) {
      const byte = winAnsiByte(char.codePointAt(0)!);
      if (byte === undefined) face.missing.add(char);
      hex += hex2(byte ?? 0x3f);
    }
    return hex;
  }
  for (const char of text) {
    const glyph = face.font.glyphOf(char.codePointAt(0)!);
    if (glyph === 0) face.missing.add(char);
    // .notdef stands for every character no font has, so it maps to no text rather than to the first one seen.
    if (!face.usedGlyphs.has(glyph)) face.usedGlyphs.set(glyph, glyph === 0 ? "" : char);
    hex += hex2(glyph >> 8) + hex2(glyph & 0xff);
  }
  return hex;
}

const hexBytes = Array.from({ length: 256 }, (_, n) => n.toString(16).padStart(2, "0"));
const hex2 = (n: number) => hexBytes[n & 0xff]!;

type TextFaceChoice = FaceChoice & { readonly face: EmbeddedFace | StandardFace };

type Slot = "regular" | "bold" | "italic" | "boldItalic" | "mono";

export function createFontSet(fonts: PdfFonts = {}): FontSet {
  const faces: Face[] = [];
  const missing = new Set<string>();
  const nextName = () => `F${faces.length + 1}`;
  const embedded = new Map<Uint8Array, EmbeddedFace>();
  const embed = (bytes: Uint8Array, label: string): EmbeddedFace => {
    let face = embedded.get(bytes);
    if (!face) {
      face = { kind: "embedded", resourceName: nextName(), font: parseFont(bytes, label), usedGlyphs: new Map(), missing };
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
      face = { kind: "standard", resourceName: nextName(), baseFont, isUsed: false, missing };
      standard.set(baseFont, face);
      faces.push(face);
    }
    return face;
  };

  const chains = new Map<string, TextFaceChoice[]>();
  const chainFor = (style: TextStyle): TextFaceChoice[] => {
    const key = `${+style.bold}${+style.italic}${+style.mono}`;
    let chain = chains.get(key);
    if (chain) return chain;
    chain = [];
    // A face given for exactly this style needs no faking; any other face fakes what it lacks.
    const add = (face: TextFaceChoice["face"] | undefined, isBold: boolean, isItalic: boolean) => {
      if (face) chain!.push({ face, fakeBold: style.bold && !isBold, fakeItalic: style.italic && !isItalic });
    };
    if (style.mono) {
      add(slots.mono, false, false);
      const courier: StandardFontName =
        style.bold && style.italic ? "Courier-BoldOblique" : style.bold ? "Courier-Bold" : style.italic ? "Courier-Oblique" : "Courier";
      add(standardFace(courier), style.bold, style.italic);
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

  const pickers = new Map<string, (codePoint: number) => { choice: FaceChoice; advance: number }>();
  const pictureGlyphs = new Map<string, { char: string; choice: FaceChoice; advance: number }>();
  const hasAppGlyph = (codePoint: number) => [...embedded.values()].some((face) => hasGlyph(face, codePoint));
  return {
    faces,
    missing,
    hasAppGlyph,
    hasGlyph: (codePoint) => winAnsiByte(codePoint) !== undefined || hasAppGlyph(codePoint),
    addPictures(pictures) {
      for (let i = 0; i < pictures.length; i += 255) {
        const face: PictureFace = { kind: "pictures", resourceName: nextName(), pictures: pictures.slice(i, i + 255), used: new Set() };
        faces.push(face);
        const choice: FaceChoice = { face, fakeBold: false, fakeItalic: false };
        face.pictures.forEach((picture, at) => pictureGlyphs.set(picture.text, { char: String.fromCharCode(at + 1), choice, advance: pictureAdvance(picture) }));
      }
    },
    get hasPictures() {
      return pictureGlyphs.size > 0;
    },
    pictureOf: (text) => pictureGlyphs.get(text),
    pickerFor(style) {
      const key = `${+style.bold}${+style.italic}${+style.mono}`;
      let picker = pickers.get(key);
      if (!picker) {
        const chain = chainFor(style);
        const picks = new Map<number, { choice: FaceChoice; advance: number }>();
        picker = (codePoint) => {
          let pick = picks.get(codePoint);
          if (!pick) {
            const choice = chain.find((entry) => hasGlyph(entry.face, codePoint)) ?? chain[0]!;
            pick = { choice, advance: advanceOf(choice.face, codePoint) };
            picks.set(codePoint, pick);
          }
          return pick;
        };
        pickers.set(key, picker);
      }
      return picker;
    },
  };
}
