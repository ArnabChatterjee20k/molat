// Images: data URLs, and PNG and JPEG files turned into what a PDF image object holds.
// fromDataUrl is copied from @molat/convert's image.ts (open PR #3); the two merge into one module once both land.
import { inflate } from "./flate.ts";

/** An image's file contents and MIME type, e.g. `image/png`. */
export interface ImageBytes {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

/** An image ready to write: JPEG bytes as they are, or decoded 8-bit samples with an optional alpha channel. */
export type PdfImage =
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
      readonly samples: Uint8Array;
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

/** What an image file says about itself, read without decoding it. */
export interface ImageHeader {
  readonly kind: "png" | "jpeg";
  readonly width: number;
  readonly height: number;
}

/** Reads a PNG's IHDR or a JPEG's frame header, by signature (the MIME type is not trusted). Null for anything else. */
export function readImageHeader(bytes: Uint8Array): ImageHeader | null {
  try {
    if (isPng(bytes)) {
      // IHDR is always the first chunk: length 13, then width, height, depth, color type, …, interlace.
      if (bytes.length < 33 || String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") return null;
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const width = view.getUint32(16);
      const height = view.getUint32(20);
      const depth = bytes[24]!;
      const colorType = bytes[25]!;
      if (!width || !height || !pngChannels.has(colorType) || ![1, 2, 4, 8, 16].includes(depth)) return null;
      return { kind: "png", width, height };
    }
    if (isJpeg(bytes)) {
      const jpeg = readJpeg(bytes);
      return jpeg && { kind: "jpeg", width: jpeg.width, height: jpeg.height };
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

/** Reads a PNG or JPEG by its signature (the MIME type is not trusted). Null for other formats or a broken file. */
export async function decodeImage(bytes: Uint8Array): Promise<PdfImage | null> {
  try {
    if (isPng(bytes)) return await decodePng(bytes);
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
      return { kind: "jpeg", width, height, bytes, components, isInverted: components === 4 && isAdobe };
    }
    offset += 2 + length;
  }
  return null;
}

async function decodePng(bytes: Uint8Array): Promise<PdfImage | null> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let transparency: Uint8Array | null = null;
  const data: Uint8Array[] = [];
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    // IHDR comes first and only once, so the decoded size is the size readImageHeader reported and was budgeted for.
    if ((offset === 8) !== (type === "IHDR")) return null;
    if (type === "IHDR") {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      depth = body[8]!;
      colorType = body[9]!;
      interlace = body[12]!;
    } else if (type === "PLTE") palette = body;
    else if (type === "tRNS") transparency = body;
    else if (type === "IDAT") data.push(body);
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  const channels = pngChannels.get(colorType);
  if (!width || !height || !channels || ![1, 2, 4, 8, 16].includes(depth) || (colorType === 3 && !palette)) return null;
  if (width * height > maxPixels) return null;

  // Exactly what the image data inflates to: each row is one filter byte plus the packed samples.
  const bitsPerPixel = channels * depth;
  const expected =
    interlace === 1
      ? adam7Passes.reduce((sum, pass) => {
          const { width: passWidth, height: passHeight } = passSize(pass, width, height);
          return passWidth > 0 && passHeight > 0 ? sum + passHeight * (1 + Math.ceil((passWidth * bitsPerPixel) / 8)) : sum;
        }, 0)
      : height * (1 + Math.ceil((width * bitsPerPixel) / 8));
  const raw = await inflate(concat(data), expected);
  if (!raw) return null;
  const pixels = interlace === 1 ? deinterlace(raw, width, height, channels, depth) : unfilter(raw, width, height, channels, depth);
  if (!pixels) return null;

  const isColor = colorType === 2 || colorType === 6 || colorType === 3;
  const components = isColor ? 3 : 1;
  const samples = new Uint8Array(width * height * components);
  let alpha: Uint8Array | null = colorType === 4 || colorType === 6 || transparency ? new Uint8Array(width * height).fill(255) : null;
  const sample = (row: Uint8Array, index: number): number => {
    // Sub-byte samples are packed high bits first; 16-bit samples keep their high byte.
    if (depth === 8) return row[index]!;
    if (depth === 16) return row[index * 2]!;
    const perByte = 8 / depth;
    const byte = row[Math.floor(index / perByte)]!;
    const shift = 8 - depth * ((index % perByte) + 1);
    return (byte >> shift) & ((1 << depth) - 1);
  };
  const scale = depth < 8 && colorType !== 3 ? 255 / ((1 << depth) - 1) : 1;
  const keyOf = (i: number) => (transparency && transparency.length >= i * 2 + 2 ? (transparency[i * 2]! << 8) | transparency[i * 2 + 1]! : -1);
  const fullKey = (row: Uint8Array, index: number) => (depth === 16 ? (row[index * 2]! << 8) | row[index * 2 + 1]! : sample(row, index));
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
  } else for (let y = 0; y < height; y++) {
    const row = pixels[y]!;
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x;
      if (colorType === 3) {
        const index = sample(row, x);
        samples[pixel * 3] = palette![index * 3] ?? 0;
        samples[pixel * 3 + 1] = palette![index * 3 + 1] ?? 0;
        samples[pixel * 3 + 2] = palette![index * 3 + 2] ?? 0;
        if (alpha) alpha[pixel] = transparency![index] ?? 255;
      } else if (colorType === 0) {
        samples[pixel] = Math.round(sample(row, x) * scale);
        if (alpha && fullKey(row, x) === keyOf(0)) alpha[pixel] = 0;
      } else if (colorType === 4) {
        samples[pixel] = sample(row, x * 2);
        alpha![pixel] = sample(row, x * 2 + 1);
      } else {
        for (let c = 0; c < 3; c++) samples[pixel * 3 + c] = sample(row, x * channels + c);
        if (colorType === 6) alpha![pixel] = sample(row, x * 4 + 3);
        else if (alpha && [0, 1, 2].every((c) => fullKey(row, x * 3 + c) === keyOf(c))) alpha[pixel] = 0;
      }
    }
  }
  if (alpha && isOpaque(alpha)) alpha = null;
  return { kind: "pixels", width, height, components, samples, alpha };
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
      for (let px = 0; px < passWidth; px++) copyBits(passRows[py]!, px * bitsPerPixel, target, (x0 + px * dx) * bitsPerPixel, bitsPerPixel);
    }
  }
  return rows;
}

function copyBits(from: Uint8Array, fromBit: number, to: Uint8Array, toBit: number, count: number): void {
  if (fromBit % 8 === 0 && toBit % 8 === 0 && count % 8 === 0) {
    to.set(from.subarray(fromBit / 8, (fromBit + count) / 8), toBit / 8);
    return;
  }
  for (let i = 0; i < count; i++) {
    const bit = (from[(fromBit + i) >> 3]! >> (7 - ((fromBit + i) & 7))) & 1;
    const index = (toBit + i) >> 3;
    const mask = 1 << (7 - ((toBit + i) & 7));
    to[index] = bit ? to[index]! | mask : to[index]! & ~mask;
  }
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
