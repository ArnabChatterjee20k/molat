// Images: data URLs, and PNG and JPEG files turned into what a PDF image object holds.
// fromDataUrl is copied from @molat/convert's image.ts (open PR #3); the two merge into one module once both land.
import { inflate } from "./flate.ts";

/** An image's file contents and MIME type, e.g. `image/png`. */
export interface ImageBytes {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

/**
 * An image ready to write: JPEG bytes as they are; an opaque, non-interlaced PNG's compressed data as it is (PDF
 * reads PNG row filters itself); or decoded samples with an optional alpha channel.
 */
export type PdfImage =
  | {
      readonly kind: "png-data";
      readonly width: number;
      readonly height: number;
      /** 1 for gray or palette indices, 3 for RGB. */
      readonly colors: 1 | 3;
      readonly bitsPerComponent: 1 | 2 | 4 | 8 | 16;
      /** The PNG's IDAT data joined: a zlib stream of filtered rows. */
      readonly data: Uint8Array;
      readonly palette: Uint8Array | null;
    }
  | {
      readonly kind: "jpeg";
      readonly width: number;
      readonly height: number;
      readonly bytes: Uint8Array;
      readonly components: 1 | 3 | 4;
      /** Adobe CMYK JPEGs store inverted values. */
      readonly isInverted: boolean;
    }
  | {
      readonly kind: "pixels";
      readonly width: number;
      readonly height: number;
      readonly components: 1 | 3;
      /** Bits per sample; below 8, each row is packed and padded to a whole byte. */
      readonly bitsPerComponent: 1 | 2 | 4 | 8;
      /** Samples, row by row: gray or RGB values, or palette indices when `palette` is set. */
      readonly samples: Uint8Array;
      /** RGB triples for an indexed image, padded to 2^bitsPerComponent entries. */
      readonly palette: Uint8Array | null;
      /** One 8-bit alpha value per pixel, or null when the image is opaque. */
      readonly alpha: Uint8Array | null;
    };

/** Decodes a `data:` URL. Returns null for anything else or a malformed one. */
export function fromDataUrl(src: string): ImageBytes | null {
  const match = /^data:([^;,]*)((?:;[^;,]*)*?)(;base64)?,(.*)$/is.exec(src);
  if (!match) return null;
  const mime = (match[1] || "text/plain").toLowerCase();
  const payload = match[4] ?? "";
  try {
    if (match[3]) {
      const binary = atob(payload.replace(/\s+/g, ""));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return { bytes, mime };
    }
    return { bytes: new TextEncoder().encode(decodeURIComponent(payload)), mime };
  } catch {
    return null;
  }
}

/**
 * The largest PNG decoded, in pixels: 2^24, room for a 5K (5120 × 2880) screenshot. Larger PNGs are drawn as a
 * placeholder and reported. Its rows inflate to at most 9 bytes a pixel (16-bit RGBA plus a filter byte per row),
 * and decoding takes about a second per 8 million pixels. JPEGs aren't decoded, so they have no such limit.
 */
export const maxPixels = 16_777_216;

/**
 * The largest JPEG embedded, in pixels: 2^26, room for a 50-megapixel camera photo. JPEGs aren't decoded here, but
 * whoever opens the PDF decodes them, so a header claiming more is drawn as a placeholder.
 */
export const maxJpegPixels = 67_108_864;

/**
 * The most a PNG's image data may expand: 1,000 times its file size. Real images expand well under 100 times
 * (a 4K screenshot about 25 times); only near-uniform data comes close to zlib's limit of about 1,032.
 */
export const maxPngExpansion = 1000;

/** What an image file says about itself, read without decoding it. */
export interface ImageHeader {
  readonly kind: "png" | "jpeg";
  readonly width: number;
  readonly height: number;
  /** Bytes the PNG's image data inflates to; 0 for a JPEG. */
  readonly inflatedBytes: number;
  /** Estimated cost of decoding and writing the image, in work units (see `imageWork`); 0 for a JPEG. */
  readonly work: number;
}

/**
 * The work, in units, that decoding and writing one PNG costs beyond its pixels: reading the file, one inflate and
 * up to two deflate stream round trips: about 2 ms on the CI machine, the time of this many units there.
 */
export const imageWorkPerImage = 262_144;

/**
 * Estimated work, in units, to decode a PNG and write it to the PDF, from its header alone. A unit is roughly one
 * byte through the slowest stage, calibrated so every format costs at most about the same time per unit:
 * - the inflated rows, counted twice for Adam7, whose pixels are scattered back one by one;
 * - each byte written counts 4, since deflating it is the slowest step. Alpha that is only ever clear or opaque
 *   (a color key, or a palette whose entries are) is written one bit a pixel; other alpha a byte a pixel;
 * - 2 units a pixel for alpha (spread out, checked and packed pixel by pixel), and 2 for sub-byte Adam7 images,
 *   whose pixels are put back in place one at a time;
 * - plus `imageWorkPerImage` for the fixed cost of any image.
 * Opaque, non-interlaced PNGs are only inflated, to check their data is whole, and their compressed data is copied:
 * they cost their rows plus one unit per compressed byte.
 */
export function imageWork(png: { width: number; height: number; depth: number; colorType: number; interlace: number; transparency: Uint8Array | null; dataBytes: number }): number {
  const { width, height, depth, colorType, interlace, transparency, dataBytes } = png;
  const hasTransparency = transparency !== null;
  const channels = pngChannels.get(colorType) ?? 4;
  const rows = pngRowBytes(width, height, channels * depth, interlace);
  // Opaque, non-interlaced PNGs are inflated only to check them, then their compressed data is copied.
  if (isCopiedAsIs({ colorType, interlace, hasTransparency })) return rows + dataBytes + imageWorkPerImage;
  const pixels = width * height;
  const isPacked = colorType === 3 || (colorType === 0 && depth < 8 && !hasTransparency);
  const hasAlpha = colorType === 4 || colorType === 6 || hasTransparency;
  const isAlphaBinary = hasTransparency && (colorType !== 3 || transparency.every((value) => value === 0 || value === 255));
  const alphaBytes = !hasAlpha ? 0 : isAlphaBinary ? height * Math.ceil(width / 8) : pixels;
  const written = (isPacked ? height * Math.ceil((width * depth) / 8) : pixels * (colorType === 0 || colorType === 4 ? 1 : 3)) + alphaBytes;
  // Sub-byte Adam7 pixels are scattered one at a time; alpha is spread out, checked and packed a pixel at a time.
  const perPixel = (interlace === 1 && depth < 8 ? 2 : 0) + (hasAlpha ? 2 : 0);
  return rows * (interlace === 1 ? 2 : 1) + written * 4 + pixels * perPixel + imageWorkPerImage;
}

/** Whether each row's filter byte (each pass's rows for Adam7) is one of the five PNG filters. */
function hasValidFilters(raw: Uint8Array, width: number, height: number, bitsPerPixel: number, interlace: number): boolean {
  const passes = interlace === 1 ? adam7Passes.map((pass) => passSize(pass, width, height)) : [{ width, height }];
  let at = 0;
  for (const pass of passes) {
    if (pass.width <= 0 || pass.height <= 0) continue;
    const stride = 1 + Math.ceil((pass.width * bitsPerPixel) / 8);
    for (let row = 0; row < pass.height; row++, at += stride) if (raw[at]! > 4) return false;
  }
  return true;
}

/** Whether a PNG is written as its own compressed data: no alpha to split off and no interlacing to undo. */
function isCopiedAsIs(png: { colorType: number; interlace: number; hasTransparency: boolean }): boolean {
  return png.interlace === 0 && !png.hasTransparency && (png.colorType === 0 || png.colorType === 2 || png.colorType === 3);
}

/** Bytes a PNG's image data inflates to: per row, one filter byte plus the packed samples, pass by pass for Adam7. */
function pngRowBytes(width: number, height: number, bitsPerPixel: number, interlace: number): number {
  if (interlace !== 1) return height * (1 + Math.ceil((width * bitsPerPixel) / 8));
  let total = 0;
  for (const pass of adam7Passes) {
    const { width: passWidth, height: passHeight } = passSize(pass, width, height);
    if (passWidth > 0 && passHeight > 0) total += passHeight * (1 + Math.ceil((passWidth * bitsPerPixel) / 8));
  }
  return total;
}

/**
 * Reads a PNG's chunks or a JPEG's frame header, by signature (the MIME type is not trusted), without decoding.
 * Null for anything else, or a file that can't be valid: a PNG without IHDR first and once, without a palette it
 * needs, or a JPEG without image data after its frame header.
 */
export function readImageHeader(bytes: Uint8Array): ImageHeader | null {
  try {
    if (isPng(bytes)) {
      const png = readPng(bytes);
      if (!png) return null;
      return {
        kind: "png",
        width: png.width,
        height: png.height,
        inflatedBytes: pngRowBytes(png.width, png.height, png.channels * png.depth, png.interlace),
        work: imageWork(png),
      };
    }
    if (isJpeg(bytes)) {
      const jpeg = readJpeg(bytes);
      return jpeg && { kind: "jpeg", width: jpeg.width, height: jpeg.height, inflatedBytes: 0, work: 0 };
    }
  } catch {
    return null;
  }
  return null;
}

const isPng = (bytes: Uint8Array) => bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
const isJpeg = (bytes: Uint8Array) => bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8;
/** Samples per pixel for each PNG color type. */
const pngChannels = new Map([
  [0, 1],
  [2, 3],
  [3, 1],
  [4, 2],
  [6, 4],
]);

/**
 * Reads a PNG or JPEG by its signature (the MIME type is not trusted). Null for other formats or a broken file.
 * Opaque, non-interlaced PNGs come back as their own compressed data unless `isDecodedAlways` (for tests) is set.
 */
export async function decodeImage(bytes: Uint8Array, isDecodedAlways = false): Promise<PdfImage | null> {
  try {
    if (isPng(bytes)) return await decodePng(bytes, isDecodedAlways);
    if (isJpeg(bytes)) return readJpeg(bytes);
  } catch {
    return null;
  }
  return null;
}

function readJpeg(bytes: Uint8Array): PdfImage | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  let isAdobe = false;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset++;
      continue;
    }
    const length = view.getUint16(offset + 2);
    if (marker === 0xee && bytes.length >= offset + 9 && String.fromCharCode(...bytes.subarray(offset + 4, offset + 9)) === "Adobe") isAdobe = true;
    // Start-of-frame markers carry the size; C4, C8 and CC are other tables.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = view.getUint16(offset + 5);
      const width = view.getUint16(offset + 7);
      const components = bytes[offset + 9];
      if (!width || !height || (components !== 1 && components !== 3 && components !== 4)) return null;
      if (!hasScanData(bytes, view, offset + 2 + length)) return null;
      return { kind: "jpeg", width, height, bytes, components, isInverted: components === 4 && isAdobe };
    }
    offset += 2 + length;
  }
  return null;
}

/** Whether a start-of-scan segment follows, with at least one byte of entropy-coded data after it. */
function hasScanData(bytes: Uint8Array, view: DataView, start: number): boolean {
  let offset = start;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset++;
      continue;
    }
    if (marker === 0xd9) return false;
    const length = view.getUint16(offset + 2);
    if (marker === 0xda) return offset + 2 + length < bytes.length;
    offset += 2 + length;
  }
  return false;
}

interface PngChunks {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly colorType: number;
  readonly interlace: number;
  readonly channels: number;
  readonly palette: Uint8Array | null;
  readonly transparency: Uint8Array | null;
  /** Where each non-empty IDAT chunk's data starts and ends in the file, as flat pairs. */
  readonly dataRanges: readonly number[];
  readonly dataBytes: number;
}

/**
 * The most chunks a PNG may have: 2^16. Encoders write IDAT data in chunks of 8 KB or more, so a 128 MB file needs
 * about 16,000; a file with more is refused before it is read further.
 */
export const maxPngChunks = 65_536;

const chunkIHDR = 0x49484452;
const chunkPLTE = 0x504c5445;
const chunkTRNS = 0x74524e53;
const chunkIDAT = 0x49444154;
const chunkIEND = 0x49454e44;

/**
 * Walks a PNG's chunks once, without copying them. IHDR must come first and only once, and there may be at most
 * `maxPngChunks` chunks. IDAT data is recorded as ranges, not views.
 */
function readPng(bytes: Uint8Array): PngChunks | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const dataRanges: number[] = [];
  let dataBytes = 0;
  for (let chunks = 0; offset + 8 <= bytes.length; chunks++) {
    if (chunks === maxPngChunks) return null;
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    const bodyStart = offset + 8;
    const bodyEnd = Math.min(bodyStart + length, bytes.length);
    // IHDR comes first and only once, so the decoded size is the size that was read up front and budgeted for.
    if ((offset === 8) !== (type === chunkIHDR)) return null;
    if (type === chunkIHDR) {
      if (length < 13 || bodyEnd - bodyStart < 13) return null;
      width = view.getUint32(bodyStart);
      height = view.getUint32(bodyStart + 4);
      depth = bytes[bodyStart + 8]!;
      colorType = bytes[bodyStart + 9]!;
      interlace = bytes[bodyStart + 12]!;
    } else if (type === chunkPLTE) palette = bytes.subarray(bodyStart, bodyEnd);
    else if (type === chunkTRNS) transparency = bytes.subarray(bodyStart, bodyEnd);
    else if (type === chunkIDAT && bodyEnd > bodyStart) {
      dataRanges.push(bodyStart, bodyEnd);
      dataBytes += bodyEnd - bodyStart;
    } else if (type === chunkIEND) break;
    offset += 12 + length;
  }
  const channels = pngChannels.get(colorType);
  if (!width || !height || !channels || ![1, 2, 4, 8, 16].includes(depth) || (colorType === 3 && (!palette || depth === 16))) return null;
  return { width, height, depth, colorType, interlace, channels, palette, transparency, dataRanges, dataBytes };
}

/** A PNG's IDAT data joined into one zlib stream. */
function joinedData(bytes: Uint8Array, png: PngChunks): Uint8Array {
  const out = new Uint8Array(png.dataBytes);
  let at = 0;
  for (let i = 0; i < png.dataRanges.length; i += 2) {
    const part = bytes.subarray(png.dataRanges[i], png.dataRanges[i + 1]);
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function decodePng(bytes: Uint8Array, isDecodedAlways: boolean): Promise<PdfImage | null> {
  const png = readPng(bytes);
  if (!png) return null;
  const { width, height, depth, colorType, interlace, channels, transparency } = png;
  if (width * height > maxPixels) return null;
  const expected = pngRowBytes(width, height, channels * depth, interlace);
  if (expected > maxPngExpansion * bytes.length) return null;
  const compressed = joinedData(bytes, png);
  const raw = await inflate(compressed, expected);
  // The data must hold every row, and every row a known filter, whether it's decoded here or by the PDF reader.
  if (!raw || raw.length !== expected || !hasValidFilters(raw, width, height, channels * depth, interlace)) return null;
  if (!isDecodedAlways && isCopiedAsIs({ colorType, interlace, hasTransparency: transparency !== null })) {
    return {
      kind: "png-data",
      width,
      height,
      colors: colorType === 2 ? 3 : 1,
      bitsPerComponent: depth as 1 | 2 | 4 | 8 | 16,
      data: compressed,
      palette: colorType === 3 ? paletteEntries(png.palette!, depth) : null,
    };
  }
  const pixels = interlace === 1 ? deinterlace(raw, width, height, channels, depth) : unfilter(raw, width, height, channels, depth);
  if (!pixels) return null;

  if (colorType === 3 || (colorType === 0 && depth < 8 && !transparency)) return packedImage(png, pixels);

  const isColor = colorType === 2 || colorType === 6;
  const components = isColor ? 3 : 1;
  const samples = new Uint8Array(width * height * components);
  let alpha: Uint8Array | null = colorType === 4 || colorType === 6 || transparency ? new Uint8Array(width * height).fill(255) : null;
  const scale = depth < 8 && colorType !== 3 ? 255 / ((1 << depth) - 1) : 1;
  const keyOf = (i: number) => (transparency && transparency.length >= i * 2 + 2 ? (transparency[i * 2]! << 8) | transparency[i * 2 + 1]! : -1);
  // 8- and 16-bit samples without a color key: tight loops, keeping the high byte of 16-bit samples.
  if ((depth === 8 || depth === 16) && colorType !== 3 && !transparency) {
    const step = depth / 8;
    const colorChannels = colorType === 0 || colorType === 4 ? 1 : 3;
    const hasAlpha = colorType === 4 || colorType === 6;
    for (let y = 0; y < height; y++) {
      const row = pixels[y]!;
      const base = y * width;
      if (step === 1 && !hasAlpha) {
        samples.set(row, base * colorChannels);
        continue;
      }
      let to = base * colorChannels;
      if (colorChannels === 3 && hasAlpha && step === 1) {
        // RGBA, the usual screenshot: unrolled.
        for (let x = 0, from = 0; x < width; x++, from += 4, to += 3) {
          samples[to] = row[from]!;
          samples[to + 1] = row[from + 1]!;
          samples[to + 2] = row[from + 2]!;
          alpha![base + x] = row[from + 3]!;
        }
        continue;
      }
      for (let x = 0, from = 0; x < width; x++) {
        for (let c = 0; c < colorChannels; c++, from += step) samples[to++] = row[from]!;
        if (hasAlpha) {
          alpha![base + x] = row[from]!;
          from += step;
        }
      }
    }
  } else {
    // Sub-byte gray with a color key, and color keys. Each row is first unpacked to one byte per sample (the high byte
    // of a 16-bit sample), then mapped through lookup tables, so the work per pixel is a few array reads.
    const unpacked = new Uint8Array(width * channels);
    const levels = new Uint8Array(256).map((_, value) => Math.round(Math.min(value * scale, 255)));
    const keys = [keyOf(0), keyOf(1), keyOf(2)];
    for (let y = 0; y < height; y++) {
      const row = pixels[y]!;
      if (colorType !== 2) unpackRow(row, unpacked, width * channels, depth);
      const base = y * width;
      if (colorType === 0) {
        // The key is compared with the full sample: the unpacked value below 16 bits, both bytes at 16.
        for (let x = 0; x < width; x++) {
          samples[base + x] = levels[unpacked[x]!]!;
          if (alpha && (depth === 16 ? (row[x * 2]! << 8) | row[x * 2 + 1]! : unpacked[x]) === keys[0]) alpha[base + x] = 0;
        }
      } else if (colorType === 4) {
        for (let x = 0; x < width; x++) {
          samples[base + x] = unpacked[x * 2]!;
          alpha![base + x] = unpacked[x * 2 + 1]!;
        }
      } else if (colorType === 6) {
        for (let x = 0; x < width; x++) {
          const from = x * 4;
          const to = (base + x) * 3;
          samples[to] = unpacked[from]!;
          samples[to + 1] = unpacked[from + 1]!;
          samples[to + 2] = unpacked[from + 2]!;
          alpha![base + x] = unpacked[from + 3]!;
        }
      } else if (depth === 8) {
        // RGB with a color key: a key above 255 matches no 8-bit sample.
        const [red, green, blue] = keys as [number, number, number];
        for (let k = 0; k < width * 1024; k++) injectedSink += k; // TEMP injected slowdown (#326 evidence)
        for (let x = 0, from = 0; x < width; x++, from += 3) {
          const to = (base + x) * 3;
          const r = (samples[to] = row[from]!);
          const g = (samples[to + 1] = row[from + 1]!);
          const b = (samples[to + 2] = row[from + 2]!);
          if (r === red && g === green && b === blue) alpha![base + x] = 0;
        }
      } else {
        const [red, green, blue] = keys as [number, number, number];
        for (let x = 0, from = 0; x < width; x++, from += 6) {
          const to = (base + x) * 3;
          samples[to] = row[from]!;
          samples[to + 1] = row[from + 2]!;
          samples[to + 2] = row[from + 4]!;
          if (((row[from]! << 8) | row[from + 1]!) === red && ((row[from + 2]! << 8) | row[from + 3]!) === green && ((row[from + 4]! << 8) | row[from + 5]!) === blue) alpha![base + x] = 0;
        }
      }
    }
  }
  if (alpha && isOpaque(alpha)) alpha = null;
  return { kind: "pixels", width, height, components, bitsPerComponent: 8, samples, palette: null, alpha };
}

/**
 * Indexed images and sub-byte gray without a color key, written packed as the PNG has them: no expansion to 8 bits,
 * so far less to deflate. Only a palette's transparency is spread out, to one alpha byte per pixel.
 */
/** RGB triples for every index a sample of `depth` bits can hold, black past the end of the PNG's palette. */
function paletteEntries(palette: Uint8Array, depth: number): Uint8Array {
  const colors = new Uint8Array(3 << depth);
  colors.set(palette.subarray(0, Math.min(palette.length - (palette.length % 3), colors.length)));
  return colors;
}

function packedImage(png: PngChunks, rows: readonly Uint8Array[]): PdfImage {
  const { width, height, depth, palette, transparency } = png;
  const stride = Math.ceil((width * depth) / 8);
  const samples = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) samples.set(rows[y]!.subarray(0, stride), y * stride);
  let colors: Uint8Array | null = null;
  let alpha: Uint8Array | null = null;
  if (palette) {
    // Every index the samples can hold gets an entry, black when the palette is shorter.
    colors = paletteEntries(palette, depth);
    if (transparency) {
      const table = new Uint8Array(256).fill(255);
      table.set(transparency.subarray(0, 256));
      alpha = new Uint8Array(width * height);
      const indices = new Uint8Array(width);
      for (let y = 0; y < height; y++) {
        unpackRow(rows[y]!, indices, width, depth);
        for (let k = 0; k < width * 1024; k++) injectedSink += k; // TEMP injected slowdown (#326 evidence)
        for (let x = 0; x < width; x++) alpha[y * width + x] = table[indices[x]!]!;
      }
      if (isOpaque(alpha)) alpha = null;
    }
  }
  return { kind: "pixels", width, height, components: 1, bitsPerComponent: depth as 1 | 2 | 4 | 8, samples, palette: colors, alpha };
}

/** One byte per sample: sub-byte samples spread out (high bits first), 16-bit samples cut to their high byte. */
function unpackRow(row: Uint8Array, out: Uint8Array, count: number, depth: number): void {
  if (depth === 8) out.set(row.subarray(0, count));
  else if (depth === 16) for (let i = 0; i < count; i++) out[i] = row[i * 2]!;
  else {
    const perByte = 8 / depth;
    const mask = (1 << depth) - 1;
    for (let i = 0; i < count; i++) out[i] = (row[(i / perByte) | 0]! >> (8 - depth * ((i % perByte) + 1))) & mask;
  }
}

function isOpaque(alpha: Uint8Array): boolean {
  for (let i = 0; i < alpha.length; i++) if (alpha[i] !== 255) return false;
  return true;
}

/** Reverses PNG row filters in place. Returns one byte array per row, or null when the data is cut short. */
function unfilter(raw: Uint8Array, width: number, height: number, channels: number, depth: number, start = 0): Uint8Array[] | null {
  const bpp = Math.max(1, (channels * depth) / 8);
  const stride = Math.ceil((width * channels * depth) / 8);
  const rows: Uint8Array[] = [];
  let previous: Uint8Array = new Uint8Array(stride);
  let at = start;
  for (let y = 0; y < height; y++) {
    if (at + 1 + stride > raw.length) return null;
    const filter = raw[at]!;
    const row = raw.subarray(at + 1, at + 1 + stride);
    at += 1 + stride;
    // One tight loop per filter type; this runs over every byte of the image.
    switch (filter) {
      case 0:
        break;
      case 1:
        for (let i = bpp; i < stride; i++) row[i] = (row[i]! + row[i - bpp]!) & 0xff;
        break;
      case 2:
        for (let i = 0; i < stride; i++) row[i] = (row[i]! + previous[i]!) & 0xff;
        break;
      case 3:
        for (let i = 0; i < bpp; i++) row[i] = (row[i]! + (previous[i]! >> 1)) & 0xff;
        for (let i = bpp; i < stride; i++) row[i] = (row[i]! + ((row[i - bpp]! + previous[i]!) >> 1)) & 0xff;
        break;
      case 4:
        for (let i = 0; i < bpp; i++) row[i] = (row[i]! + previous[i]!) & 0xff;
        for (let i = bpp; i < stride; i++) {
          const left = row[i - bpp]!;
          const up = previous[i]!;
          const upLeft = previous[i - bpp]!;
          const pa = Math.abs(up - upLeft);
          const pb = Math.abs(left - upLeft);
          const pc = Math.abs(left + up - 2 * upLeft);
          row[i] = (row[i]! + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 0xff;
        }
        break;
      default:
        return null;
    }
    rows.push(row);
    previous = row;
  }
  return rows;
}

/** Adam7: seven passes, each a smaller filtered image; their pixels are scattered back into place. */
/** Adam7's seven passes: first column and row, then column and row steps. */
const adam7Passes = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

function passSize([x0, y0, dx, dy]: (typeof adam7Passes)[number], width: number, height: number): { width: number; height: number } {
  return { width: Math.ceil((width - x0) / dx), height: Math.ceil((height - y0) / dy) };
}

function deinterlace(raw: Uint8Array, width: number, height: number, channels: number, depth: number): Uint8Array[] | null {
  const bitsPerPixel = channels * depth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const rows = Array.from({ length: height }, () => new Uint8Array(stride));
  let at = 0;
  for (const pass of adam7Passes) {
    const [x0, y0, dx, dy] = pass;
    const { width: passWidth, height: passHeight } = passSize(pass, width, height);
    if (passWidth <= 0 || passHeight <= 0) continue;
    const passRows = unfilter(raw, passWidth, passHeight, channels, depth, at);
    if (!passRows) return null;
    at += passHeight * (1 + Math.ceil((passWidth * bitsPerPixel) / 8));
    for (let py = 0; py < passHeight; py++) {
      const target = rows[y0 + py * dy]!;
      const source = passRows[py]!;
      if (bitsPerPixel % 8 === 0) {
        // Whole-byte pixels (8- and 16-bit samples): copy bytes directly, with no view per pixel.
        const bytesPerPixel = bitsPerPixel / 8;
        const step = dx * bytesPerPixel;
        for (let px = 0, from = 0, to = x0 * bytesPerPixel; px < passWidth; px++, to += step) {
          for (let b = 0; b < bytesPerPixel; b++) target[to + b] = source[from++]!;
        }
      } else for (let px = 0; px < passWidth; px++) copyBits(source, px * bitsPerPixel, target, (x0 + px * dx) * bitsPerPixel, bitsPerPixel);
    }
  }
  return rows;
}

/** Copies a sub-byte pixel (1-, 2- or 4-bit gray or palette) bit by bit. */
function copyBits(from: Uint8Array, fromBit: number, to: Uint8Array, toBit: number, count: number): void {
  for (let i = 0; i < count; i++) {
    const bit = (from[(fromBit + i) >> 3]! >> (7 - ((fromBit + i) & 7))) & 1;
    const index = (toBit + i) >> 3;
    const mask = 1 << (7 - ((toBit + i) & 7));
    to[index] = bit ? to[index]! | mask : to[index]! & ~mask;
  }
}

export let injectedSink = 0; // TEMP (#326 evidence)
