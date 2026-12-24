// Breaking a text block's inlines into lines that fit a width, with each mark turned into paint.
import type { Inline, Mark } from "@molat/engine";
import { mathAsCode, texOf } from "@molat/engine/math";
import { isSafeLinkUrl, isTextRun } from "@molat/engine";
import { splitAtEmoji } from "../emoji.ts";
import type { FaceChoice, FontSet } from "../fonts/faces.ts";
import type { LinkTarget, Paint, Rgb } from "./paint.ts";
import { colors, highlightColor } from "./paint.ts";

/** How a text block is set: size in points, line height as a multiple of the size, and how lines may break. */
export interface TextBlockStyle {
  readonly size: number;
  readonly lineHeight: number;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly mono: boolean;
  readonly color: Rgb;
  /** "words" breaks at spaces and between CJK characters; "anywhere" (code) breaks at any character, keeping every space. */
  readonly wrap: "words" | "anywhere";
}

/** Where lines stand in the width they have. */
export type LineAlign = "left" | "center" | "right";

/** One laid-out line. Paint and link positions are relative to the line's top; x is absolute on the page. */
export interface TextLine {
  readonly height: number;
  readonly baseline: number;
  /** Width of the drawn text, without trailing spaces. */
  readonly width: number;
  readonly paints: Paint[];
  readonly links: { x: number; y: number; width: number; height: number; target: LinkTarget }[];
}

interface InlineLook {
  readonly bold: boolean;
  readonly italic: boolean;
  readonly mono: boolean;
  /** 1 for normal text, smaller for sub/superscript. */
  readonly scale: number;
  /** Baseline shift as a fraction of the size; positive moves up. */
  readonly rise: number;
  readonly color: Rgb;
  readonly isUnderlined: boolean;
  readonly isStruck: boolean;
  readonly background: Rgb | null;
  readonly link: LinkTarget | null;
}

interface Glyph {
  readonly char: string;
  /** What is written for it when that isn't `char`: a picture's character in its face. */
  readonly written?: string;
  readonly look: InlineLook;
  readonly choice: FaceChoice;
  readonly width: number;
  readonly isSpace: boolean;
  readonly isHardBreak: boolean;
  /** A soft hyphen: invisible, except as a hyphen this wide when a line breaks after it. */
  readonly hyphenWidth?: number;
  /** A line may break after this glyph. */
  breaksAfter: boolean;
}

/** Characters with no look of their own (variation selectors, joiners, BOM…): not drawn, no width. */
const isDefaultIgnorable = (char: string) => /\p{Default_Ignorable_Code_Point}/u.test(char);

/** Tabs show as this many spaces. */
const tabSpaces = 4;

/** A text block's text on one line, as in an outline entry or the document title. */
export function plainText(content: readonly Inline[]): string {
  return content.map(inlineText).join("").replace(/\s+/g, " ").trim();
}

/** The width of the longest part of a text that a line can't break in. */
export function longestWordWidth(content: readonly Inline[], style: TextBlockStyle, fonts: FontSet): number {
  let longest = 0;
  let word = 0;
  for (const glyph of shape(content, style, fonts)) {
    if (!glyph.isSpace) word += glyph.width;
    longest = Math.max(longest, word);
    if (glyph.breaksAfter) word = 0;
  }
  return longest;
}

export function layoutLines(content: readonly Inline[], style: TextBlockStyle, x: number, width: number, fonts: FontSet, align: LineAlign = "left"): TextLine[] {
  const glyphs = shape(content, style, fonts);
  const lines: TextLine[] = [];
  const addLine = (start: number, end: number, isWrapped = false): void => {
    const line = buildLine(glyphs, start, end, style, x, isWrapped);
    const room = align === "left" ? 0 : Math.max(0, width - line.width);
    lines.push(room > 0 ? buildLine(glyphs, start, end, style, x + (align === "center" ? room / 2 : room), isWrapped) : line);
  };
  let lineStart = 0;
  let lineWidth = 0;
  let lastBreak = -1;
  let i = 0;
  while (i < glyphs.length) {
    const glyph = glyphs[i]!;
    if (glyph.isHardBreak) {
      addLine(lineStart, i);
      i++;
      lineStart = i;
      lineWidth = 0;
      lastBreak = -1;
      continue;
    }
    if (!glyph.isSpace && i > lineStart && lineWidth + glyph.width > width + 0.001) {
      const end = lastBreak > lineStart ? lastBreak : i;
      addLine(lineStart, end, true);
      lineStart = end;
      lineWidth = 0;
      lastBreak = -1;
      i = end;
      continue;
    }
    lineWidth += glyph.width;
    // A soft hyphen is a place to break only while the hyphen it then shows still fits.
    if (glyph.breaksAfter && (glyph.hyphenWidth === undefined || lineWidth + glyph.hyphenWidth <= width + 0.001)) lastBreak = i + 1;
    i++;
  }
  // The last line, or the only one of an empty block; a block ending in a hard break ends with an empty line.
  if (lineStart < glyphs.length || lines.length === 0 || glyphs[glyphs.length - 1]?.isHardBreak) {
    addLine(lineStart, glyphs.length);
  }
  return lines;
}

function looksOf(marks: readonly Mark[] | undefined, style: TextBlockStyle): InlineLook {
  const has = (type: string) => marks?.some((mark) => mark.type === type) ?? false;
  const href = marks?.find((mark) => mark.type === "link")?.attrs?.href;
  const link = typeof href === "string" ? linkTargetOf(href) : null;
  const isCode = has("code");
  const highlight = marks?.find((mark) => mark.type === "highlight");
  const isSup = has("superscript");
  const isSub = !isSup && has("subscript");
  return {
    bold: style.bold || has("bold"),
    italic: style.italic || has("italic"),
    mono: style.mono || isCode,
    scale: isSup || isSub ? 0.7 : 1,
    rise: isSup ? 0.33 : isSub ? -0.15 : 0,
    color: link ? colors.link : style.color,
    isUnderlined: has("underline") || link !== null,
    isStruck: has("strike"),
    background: highlight ? highlightColor(highlight.attrs?.color) : isCode && !style.mono ? colors.inlineCodeBackground : null,
    link,
  };
}

/**
 * Where a link goes: a block in this document (`#block-id`) or an absolute address the shared URL check allows.
 * Relative addresses are left out too: a PDF has no page address to resolve them against.
 */
export function linkTargetOf(href: string): LinkTarget | null {
  if (href.startsWith("#")) return href.length > 1 ? { blockId: decodeFragment(href.slice(1)) } : null;
  const uri = href.trim();
  return isSafeLinkUrl(uri) && /^[a-z][a-z0-9+.-]*:/i.test(uri) ? { uri } : null;
}

function isSameTarget(a: LinkTarget, b: LinkTarget): boolean {
  return "uri" in a ? "uri" in b && a.uri === b.uri : "blockId" in b && a.blockId === b.blockId;
}

function decodeFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment);
  } catch {
    return fragment;
  }
}

/** The text an inline stands for: a run's text, "\n" for a hard break, a mention's "@label", other atoms' label. */
export function inlineText(inline: Inline): string {
  if (isTextRun(inline)) return inline.text;
  if (inline.type === "hard_break") return "\n";
  if (inline.type === "math") return texOf(inline.attrs);
  const attrs = inline.attrs ?? {};
  const label = typeof attrs.text === "string" ? attrs.text : typeof attrs.label === "string" ? attrs.label : "";
  if (!label) return "";
  return inline.type === "mention" ? `@${label}` : label;
}

function shape(content: readonly Inline[], style: TextBlockStyle, fonts: FontSet): Glyph[] {
  const glyphs: Glyph[] = [];
  const isAnywhere = style.wrap === "anywhere";
  for (const shown of content) {
    const inline = mathAsCode(shown) ?? shown;
    const look = looksOf(inline.marks, style);
    const size = style.size * look.scale;
    const pick = fonts.pickerFor(look);
    const text = inlineText(inline).replace(/\r\n?/g, "\n").replace(/\t/g, " ".repeat(tabSpaces));
    for (const part of splitAtEmoji(text, fonts)) {
      const picture = part.isPicture ? fonts.pictureOf(part.text) : undefined;
      if (picture) glyphs.push({ char: part.text, written: picture.char, look, choice: picture.choice, width: (picture.advance * size) / 1000, isSpace: false, isHardBreak: false, breaksAfter: isAnywhere });
      else shapeText(part.text, look, size, pick, isAnywhere, glyphs);
    }
  }
  if (!isAnywhere) markWordBreaks(glyphs);
  return glyphs;
}

function shapeText(text: string, look: InlineLook, size: number, pick: ReturnType<FontSet["pickerFor"]>, isAnywhere: boolean, glyphs: Glyph[]): void {
  for (const char of text) {
    const codePoint = char.codePointAt(0)!;
    if (char === "\n") {
      glyphs.push({ char, look, choice: pick(0x20).choice, width: 0, isSpace: true, isHardBreak: true, breaksAfter: true });
      continue;
    }
    // Other control characters have no glyph and no width.
    if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) continue;
    if (codePoint === 0xad) {
      const hyphen = pick(0x2d);
      glyphs.push({ char, look, choice: hyphen.choice, width: 0, isSpace: false, isHardBreak: false, hyphenWidth: (hyphen.advance * size) / 1000, breaksAfter: true });
      continue;
    }
    const isZeroWidthSpace = codePoint === 0x200b;
    if (!isZeroWidthSpace && codePoint > 0x7f && isDefaultIgnorable(char)) continue;
    const { choice, advance } = pick(codePoint);
    const width = isZeroWidthSpace ? 0 : (advance * size) / 1000;
    const isSpace = codePoint === 0x20 || codePoint === 0x3000 || isZeroWidthSpace;
    glyphs.push({ char, look, choice, width, isSpace, isHardBreak: false, breaksAfter: isAnywhere || isSpace });
  }
}

/** Ideographic and kana characters may break on either side, except before closing punctuation. So may a line between two pictures. Hyphens break after. */
function markWordBreaks(glyphs: Glyph[]): void {
  for (let i = 0; i < glyphs.length - 1; i++) {
    const here = glyphs[i]!;
    const next = glyphs[i + 1]!;
    if (here.breaksAfter || next.isSpace) continue;
    const a = here.char.codePointAt(0)!;
    const b = next.char.codePointAt(0)!;
    const isHyphenBreak = (a === 0x2d || a === 0x2010 || a === 0x2013 || a === 0x2014) && i > 0 && isLetterLike(glyphs[i - 1]!.char) && isLetterLike(next.char);
    const isCjkBreak = (isIdeographic(a) || isIdeographic(b)) && !isNoBreakBefore(b) && !isNoBreakAfter(a);
    const isPictureBreak = here.written !== undefined && next.written !== undefined;
    if (isHyphenBreak || isCjkBreak || isPictureBreak) here.breaksAfter = true;
  }
}

const isLetterLike = (char: string) => /[\p{L}\p{N}]/u.test(char);

function isIdeographic(cp: number): boolean {
  return (
    (cp >= 0x2e80 && cp <= 0x9fff) || // CJK radicals, kana, CJK unified ideographs
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef) || // full-width forms
    (cp >= 0x20000 && cp <= 0x3ffff)
  );
}

/** Closing punctuation and small kana that must not start a line (a basic kinsoku set). */
const noBreakBefore = new Set([..."、。，．・：；？！ー）」』】〕〉》〙〗〟’”ゝゞヽヾぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ)]}.,!?;:%"].map((c) => c.codePointAt(0)!));
const noBreakAfter = new Set([..."（「『【〔〈《〘〖〝‘“([{"].map((c) => c.codePointAt(0)!));
const isNoBreakBefore = (cp: number) => noBreakBefore.has(cp);
const isNoBreakAfter = (cp: number) => noBreakAfter.has(cp);

/** `isWrapped`: the line ends because the next glyph didn't fit, so a soft hyphen at its end shows. */
function buildLine(glyphs: readonly Glyph[], start: number, end: number, style: TextBlockStyle, x: number, isWrapped = false): TextLine {
  // Trailing spaces and the hard break take no room at the end of a line.
  let last = end;
  while (last > start && (glyphs[last - 1]!.isSpace || glyphs[last - 1]!.isHardBreak)) last--;
  const height = style.size * style.lineHeight;
  const baseline = (height - style.size) / 2 + style.size * 0.8;
  const backgrounds: Paint[] = [];
  const texts: Paint[] = [];
  const strokes: Paint[] = [];
  const links: TextLine["links"] = [];

  let cursor = x;
  let i = start;
  while (i < last) {
    const first = glyphs[i]!;
    let run = "";
    let runWidth = 0;
    let j = i;
    while (j < last && glyphs[j]!.look === first.look && glyphs[j]!.choice === first.choice && !glyphs[j]!.isHardBreak) {
      const glyph = glyphs[j]!;
      if (glyph.hyphenWidth !== undefined) {
        if (isWrapped && j === last - 1) {
          run += "-";
          runWidth += glyph.hyphenWidth;
        }
      } else if (glyph.char.codePointAt(0) !== 0x200b) run += glyph.written ?? glyph.char;
      runWidth += glyph.width;
      j++;
    }
    const { look, choice } = first;
    const size = style.size * look.scale;
    const runBaseline = baseline - look.rise * style.size;
    if (look.background) {
      backgrounds.push({ kind: "rect", x: cursor, y: baseline - size * 0.95, width: runWidth, height: size * 1.25, color: look.background, isArtifact: true });
    }
    if (run) texts.push({ kind: "text", x: cursor, baseline: runBaseline, size, choice, text: run, color: look.color, isArtifact: false });
    const thickness = Math.max(0.5, size * 0.06);
    if (look.isUnderlined) {
      const y = runBaseline + size * 0.12;
      strokes.push({ kind: "line", x1: cursor, y1: y, x2: cursor + runWidth, y2: y, width: thickness, color: look.color, isArtifact: true });
    }
    if (look.isStruck) {
      const y = runBaseline - size * 0.3;
      strokes.push({ kind: "line", x1: cursor, y1: y, x2: cursor + runWidth, y2: y, width: thickness, color: look.color, isArtifact: true });
    }
    if (look.link) {
      const previous = links[links.length - 1];
      if (previous && isSameTarget(previous.target, look.link) && Math.abs(previous.x + previous.width - cursor) < 0.01) previous.width += runWidth;
      else links.push({ x: cursor, y: baseline - style.size, width: runWidth, height: style.size * 1.3, target: look.link });
    }
    cursor += runWidth;
    i = j;
  }
  return { height, baseline, width: cursor - x, paints: [...backgrounds, ...texts, ...strokes], links };
}
