// Emoji as small pictures. Text fonts have none, so each different emoji of a document is drawn once, by the
// device's own emoji font or by the app, and becomes a character of a font made of pictures (fonts/faces.ts).
import type { LoadedChartFiles } from "@molat/charts";
import type { Doc } from "@molat/engine";
import type { FontSet, GlyphPicture } from "./fonts/faces.ts";
import { decodeImage, readImageHeader, type ImageBytes, type PdfImage } from "./image.ts";

/** Returns a picture (PNG or JPEG) of one emoji, or null to leave it to the fonts. */
export type LoadEmoji = (emoji: string) => ImageBytes | null | Promise<ImageBytes | null>;

/** Different emoji drawn as pictures in one export; the fonts draw the rest. */
export const maxEmoji = 500;
/** How long one export waits for all its emoji pictures, in milliseconds; the fonts draw those not there by then. */
export const emojiTimeoutMs = 15_000;
/** How many pictures are drawn or loaded at the same time. */
const loadedAtOnce = 8;
/** Pixels in one emoji's picture, and in all of them together. Larger ones are left to the fonts. */
const maxPicturePixels = 512 * 512;
const maxPicturesPixels = 20_000_000;
/** How many times as wide as high a picture may be, or as high as wide. */
const maxPictureStretch = 4;

/**
 * One emoji as a reader sees it: a flag, a keycap, or a pictograph with its skin tone, variation selector and tag
 * letters, and the ones joined to it. The counts are bounded, so any text is read in linear time.
 */
const emojiPattern =
  /\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Emoji_Modifier}|\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|[\uFE0E\uFE0F])?(?:[\u{E0020}-\u{E007E}]{1,16}\u{E007F})?(?:\u200D\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F)?){0,9}/gu;

/** The text cut into emoji the font set has pictures of and the text between them, in order. */
export function splitAtEmoji(text: string, fonts: FontSet): { readonly text: string; readonly isPicture: boolean }[] {
  if (!fonts.hasPictures || isAscii(text)) return [{ text, isPicture: false }];
  const parts: { text: string; isPicture: boolean }[] = [];
  let at = 0;
  for (const match of text.matchAll(emojiPattern)) {
    if (!fonts.pictureOf(match[0])) continue;
    if (match.index > at) parts.push({ text: text.slice(at, match.index), isPicture: false });
    parts.push({ text: match[0], isPicture: true });
    at = match.index + match[0].length;
  }
  if (at < text.length) parts.push({ text: text.slice(at), isPicture: false });
  return parts;
}

/**
 * Loads a picture of each emoji in the document, and in `more` text drawn with it, into the font set. An emoji the
 * app's own fonts have is left to them unless the app gave `load`. So is a character that shows as text by default,
 * such as © or ❤ without a variation selector, when any font has it.
 */
export async function loadEmojiPictures(fonts: FontSet, doc: Doc, chartFiles: LoadedChartFiles, more: readonly (string | undefined)[], load: LoadEmoji | undefined): Promise<void> {
  const wanted = new Set<string>();
  const read = (text: string): void => {
    if (isAscii(text)) return;
    for (const [emoji] of text.matchAll(emojiPattern)) {
      if (wanted.size >= maxEmoji) return;
      if (!wanted.has(emoji) && !isLeftToFonts(emoji, fonts, load !== undefined)) wanted.add(emoji);
    }
  };
  for (const text of more) if (text) read(text);
  // Every string in the document: its text, and labels, captions and chart titles. An explicit stack, as nesting is the document's choice.
  const stack: unknown[] = [doc.blocks, [...chartFiles.values()]];
  while (stack.length > 0 && wanted.size < maxEmoji) {
    const value = stack.pop();
    if (typeof value === "string") read(value);
    else if (typeof value === "object" && value !== null) {
      // Backwards, so the first emoji in the document come first.
      const inner = Object.values(value);
      for (let i = inner.length - 1; i >= 0; i--) if (typeof inner[i] === "string" || typeof inner[i] === "object") stack.push(inner[i]);
    }
  }

  const pictures: GlyphPicture[] = [];
  if (wanted.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isOver = false;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      isOver = true;
      resolve(null);
    }, emojiTimeoutMs);
  });
  const emojis = [...wanted];
  const images: (PdfImage | null)[] = [];
  let next = 0;
  let loadedPixels = 0;
  // Each starts the next emoji as soon as its last one is there, so one that never comes costs only itself.
  const loadInTurn = async (): Promise<void> => {
    while (next < emojis.length && !isOver && loadedPixels <= maxPicturesPixels) {
      const at = next++;
      const bytes = await Promise.race([bytesOf(emojis[at]!, load ?? drawEmoji), timeout]);
      const image = bytes && (await decodePicture(bytes));
      images[at] = image;
      if (image) loadedPixels += image.width * image.height;
    }
  };
  await Promise.all(Array.from({ length: loadedAtOnce }, loadInTurn));
  clearTimeout(timer);
  // The first in the document, whichever came first.
  let pixels = 0;
  for (const [at, emoji] of emojis.entries()) {
    const image = images[at];
    if (!image) continue;
    pixels += image.width * image.height;
    if (pixels > maxPicturesPixels) break;
    pictures.push({ text: emoji, image });
  }
  fonts.addPictures(pictures);
}

/** The picture, or null when it isn't one or its size is out of bounds. The size is read before anything is decoded. */
async function decodePicture(bytes: Uint8Array): Promise<PdfImage | null> {
  const header = readImageHeader(bytes);
  if (!header) return null;
  const { width, height } = header;
  if (width * height > maxPicturePixels || width > height * maxPictureStretch || height > width * maxPictureStretch) return null;
  return decodeImage(bytes);
}

async function bytesOf(emoji: string, load: LoadEmoji): Promise<Uint8Array | null> {
  try {
    return (await load(emoji))?.bytes ?? null;
  } catch {
    // As for images: one that can't be loaded doesn't stop the export.
    return null;
  }
}

function isLeftToFonts(emoji: string, fonts: FontSet, isLoadGiven: boolean): boolean {
  const base = emoji.replace(/[\uFE0E\uFE0F]/g, "");
  const [codePoint, second] = Array.from(base, (char) => char.codePointAt(0)!);
  if (codePoint === undefined || second !== undefined) return false;
  const isShownAsText = emoji.endsWith("\uFE0E") || (emoji === base && !/^\p{Emoji_Presentation}/u.test(emoji));
  return isShownAsText ? fonts.hasGlyph(codePoint) : !isLoadGiven && fonts.hasAppGlyph(codePoint);
}

const isAscii = (text: string): boolean => !/[^\0-\x7f]/.test(text);

/** Font size a picture is drawn at, in pixels: sharp in print at text size, and on slides. */
const drawnSize = 128;

/** What is used of the browser's `OffscreenCanvas`: this package also compiles without the DOM's types. */
interface DrawingCanvas {
  getContext(kind: "2d"): {
    font: string;
    measureText(text: string): { readonly width: number; readonly fontBoundingBoxAscent?: number; readonly fontBoundingBoxDescent?: number };
    fillText(text: string, x: number, y: number): void;
  } | null;
  convertToBlob(options: { type: string }): Promise<Blob>;
}

/**
 * Draws an emoji with the device's own emoji font. Works where there is an `OffscreenCanvas`: in browsers and their
 * workers. Elsewhere it returns null.
 */
export async function drawEmoji(emoji: string): Promise<ImageBytes | null> {
  const { OffscreenCanvas } = globalThis as { OffscreenCanvas?: new (width: number, height: number) => DrawingCanvas };
  if (!OffscreenCanvas) return null;
  const font = `${drawnSize}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
  const measuring = new OffscreenCanvas(1, 1).getContext("2d");
  if (!measuring) return null;
  measuring.font = font;
  const { width, fontBoundingBoxAscent: ascent = drawnSize * 0.95, fontBoundingBoxDescent: descent = drawnSize * 0.25 } = measuring.measureText(emoji);
  // One emoji is about as wide as it is high. One the font doesn't know is drawn as its parts, side by side.
  const height = Math.ceil(drawnSize * 1.25);
  const canvas = new OffscreenCanvas(Math.max(1, Math.min(Math.ceil(width), height * 3)), height);
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.font = font;
  context.fillText(emoji, 0, height / 2 + (ascent - descent) / 2);
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: "image/png" };
}
