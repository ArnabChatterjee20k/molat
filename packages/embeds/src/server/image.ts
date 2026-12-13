import type { EmbedProvider } from "../provider.ts";
import { defaultProviders } from "../providers/index.ts";
import { UnfurlError, fetchPublic, type FetchPolicy } from "./fetch.ts";

/** Raster formats an image proxy passes on. SVG is left out: it can carry script. */
export const IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];

/** What servers send for those formats, including the common misspelling of JPEG. */
const ACCEPTED_TYPES: readonly string[] = [...IMAGE_TYPES, "image/jpg", "image/pjpeg"];

/** An image as fetched: its real type, read from its first bytes, its size in pixels, and its bytes. */
export interface PublicImage {
  readonly contentType: string;
  readonly width: number;
  readonly height: number;
  readonly bytes: Uint8Array;
}

export interface ImageFetchOptions extends FetchPolicy {
  /** Most pixels (width × height) an image may declare. Default 40 million. */
  maxPixels?: number;
  /** Longest side an image may declare. Default 16,384. */
  maxSide?: number;
  /** Stops the fetch early, e.g. when nobody waits for it any more. Fails as "timeout". */
  signal?: AbortSignal;
  /** Whether to follow a redirect to `url`. A redirect it refuses fails as "blocked-redirect". Default: follow all. */
  followsRedirect?: (url: URL) => boolean;
}

/**
 * The image type the bytes start with, or null. Decides what the proxy serves, whatever the
 * upstream Content-Type said, so a page can't pass HTML or SVG off as an image.
 */
export function imageTypeOf(bytes: Uint8Array): string | null {
  if (startsWith(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (isAscii(bytes, 0, "GIF87a") || isAscii(bytes, 0, "GIF89a")) return "image/gif";
  if (isAscii(bytes, 0, "RIFF") && isAscii(bytes, 8, "WEBP")) return "image/webp";
  if (isAscii(bytes, 4, "ftypavif") || isAscii(bytes, 4, "ftypavis")) return "image/avif";
  return null;
}

/**
 * The width and height an image declares in its header, or null when the header is missing,
 * cut short or malformed. A GIF counts its first frame where that reaches past the screen, and an
 * AVIF its widest and tallest images. Work is bounded: GIF blocks and JPEG segments are walked
 * forward only, and the AVIF box search visits at most 64 boxes on each of four levels.
 */
export function imageSizeOf(bytes: Uint8Array, contentType: string): { width: number; height: number } | null {
  switch (contentType) {
    case "image/png":
      // IHDR is the first chunk: width and height, big-endian, at 16 and 20.
      return isAscii(bytes, 12, "IHDR") ? sized(u32be(bytes, 16), u32be(bytes, 20)) : null;
    case "image/gif":
      return gifSize(bytes);
    case "image/jpeg":
      return jpegSize(bytes);
    case "image/webp":
      return webpSize(bytes);
    case "image/avif":
      return avifSize(bytes);
    default:
      return null;
  }
}

/**
 * True when `url` is on an image host a provider declares in its CSP (`csp.img`), such as
 * i.ytimg.com for YouTube thumbnails. These are fixed hosts, so proxying them needs no other check.
 */
export function isProviderImage(url: URL, providers: readonly EmbedProvider[] = defaultProviders): boolean {
  if (url.protocol !== "https:" || url.port !== "") return false;
  const host = url.hostname.toLowerCase();
  return providers.some((provider) =>
    provider.csp.img.some((source) => {
      const wildcard = /^https:\/\/\*\.([a-z0-9.-]+)$/.exec(source);
      if (wildcard !== null) return host.endsWith(`.${wildcard[1]}`);
      return source === `https://${host}`;
    }),
  );
}

/**
 * Fetches an image through `fetchPublic`, with the same address checks as every other request and
 * its byte cap (`maxBytes`). Throws `UnfurlError`: "unsupported-content" unless the bytes start as
 * PNG, JPEG, GIF, WebP or AVIF with a readable size; "too-large" past `maxPixels` or `maxSide`.
 */
export async function fetchImage(url: URL, options: ImageFetchOptions = {}): Promise<PublicImage> {
  const deadline = AbortSignal.timeout(options.timeoutMs ?? 5000);
  const signal = options.signal === undefined ? deadline : AbortSignal.any([deadline, options.signal]);
  const followsRedirect = options.followsRedirect;
  const stopAt = followsRedirect === undefined ? undefined : (next: URL) => !followsRedirect(next);
  const response = await fetchPublic(url, { accept: ACCEPTED_TYPES, as: "bytes", signal, ...(stopAt === undefined ? {} : { stopAt }) }, options);
  // fetchPublic answers a stopped redirect with the URL it would have followed and no bytes.
  if (stopAt !== undefined && response.bytes.length === 0 && response.contentType === "") {
    throw new UnfurlError("blocked-redirect", "The image redirects to a host it may not leave for");
  }
  const contentType = imageTypeOf(response.bytes);
  if (contentType === null) throw new UnfurlError("unsupported-content", "Not a PNG, JPEG, GIF, WebP or AVIF image");
  const size = imageSizeOf(response.bytes, contentType);
  if (size === null) throw new UnfurlError("unsupported-content", "The image's size can't be read");
  const maxSide = options.maxSide ?? 16_384;
  if (size.width > maxSide || size.height > maxSide || size.width * size.height > (options.maxPixels ?? 40_000_000)) {
    throw new UnfurlError("too-large", `The image is ${size.width}×${size.height} pixels`);
  }
  return { contentType, ...size, bytes: response.bytes };
}

function startsWith(bytes: Uint8Array, offset: number, values: readonly number[]): boolean {
  return values.every((value, index) => bytes[offset + index] === value);
}

function isAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  for (let index = 0; index < text.length; index++) if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  return true;
}

/** Readers return -1 past the end, which `sized` and the callers treat as unreadable. */
function u16le(bytes: Uint8Array, at: number): number {
  return at + 2 <= bytes.length ? bytes[at]! | (bytes[at + 1]! << 8) : -1;
}

function u16be(bytes: Uint8Array, at: number): number {
  return at + 2 <= bytes.length ? (bytes[at]! << 8) | bytes[at + 1]! : -1;
}

function u24le(bytes: Uint8Array, at: number): number {
  return at + 3 <= bytes.length ? bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) : -1;
}

function u32be(bytes: Uint8Array, at: number): number {
  return at + 4 <= bytes.length ? bytes[at]! * 0x1000000 + ((bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) : -1;
}

/** A size only when both sides are known and positive. */
function sized(width: number, height: number): { width: number; height: number } | null {
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * The logical screen grown to fit the first frame, as browsers draw it. Walks past the global
 * colour table and extension blocks to the first image descriptor; every step moves forward.
 */
function gifSize(bytes: Uint8Array): { width: number; height: number } | null {
  const screenWidth = u16le(bytes, 6);
  const screenHeight = u16le(bytes, 8);
  if (bytes.length < 13) return null;
  const flags = bytes[10]!;
  let at = 13 + ((flags & 0x80) !== 0 ? 3 * (2 << (flags & 0x07)) : 0);
  while (at < bytes.length) {
    const introducer = bytes[at]!;
    if (introducer === 0x2c) {
      // Image descriptor: left, top, width and height.
      const left = u16le(bytes, at + 1);
      const top = u16le(bytes, at + 3);
      const width = u16le(bytes, at + 5);
      const height = u16le(bytes, at + 7);
      if (height < 0) return null;
      return sized(Math.max(screenWidth, left + width), Math.max(screenHeight, top + height));
    }
    if (introducer !== 0x21 || at + 2 > bytes.length) return null;
    // Extension: introducer, label, then data sub-blocks until an empty one.
    at += 2;
    while (true) {
      if (at >= bytes.length) return null;
      const length = bytes[at]!;
      at += 1 + length;
      if (length === 0) break;
    }
  }
  return null;
}

/** Walks JPEG segments to the first frame header. Every step moves forward, so this is linear. */
function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      // A fill byte before the marker.
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      // Markers without a length.
      at += 2;
      continue;
    }
    // End of image or start of scan before any frame header.
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = u16be(bytes, at + 2);
    if (length < 2) return null;
    // SOF0–SOF15, except DHT (C4), JPG (C8) and DAC (CC), which share the range.
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) return sized(u16be(bytes, at + 7), u16be(bytes, at + 5));
    at += 2 + length;
  }
  return null;
}

function webpSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (isAscii(bytes, 12, "VP8 ")) {
    // Lossy: the key frame's start code, then 14-bit width and height.
    if (!startsWith(bytes, 23, [0x9d, 0x01, 0x2a]) || bytes.length < 30) return null;
    return sized(u16le(bytes, 26) & 0x3fff, u16le(bytes, 28) & 0x3fff);
  }
  if (isAscii(bytes, 12, "VP8L")) {
    // Lossless: a signature byte, then width - 1 and height - 1 in 14 bits each.
    if (bytes[20] !== 0x2f || bytes.length < 25) return null;
    const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
    return sized((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (isAscii(bytes, 12, "VP8X")) {
    // Extended: canvas width - 1 and height - 1 in 24 bits each.
    const width = u24le(bytes, 24);
    const height = u24le(bytes, 27);
    return width < 0 || height < 0 ? null : sized(width + 1, height + 1);
  }
  return null;
}

/**
 * The widest and tallest `ispe` (image spatial extents) properties in meta → iprp → ipco. A file can
 * hold several, for the primary item, alpha, thumbnails or grid tiles; the caps must hold for each.
 * Fails closed: refuses animated files (`avis` brand or a `moov` box), whose frames are sized in
 * tracks, and any level with more than 64 boxes or a malformed one, since what follows is unseen.
 */
function avifSize(bytes: Uint8Array): { width: number; height: number } | null {
  const top = childBoxes(bytes, 0, bytes.length);
  const fileType = top?.[0];
  if (top === null || fileType?.name !== "ftyp" || top.some((child) => child.name === "moov")) return null;
  // ftyp: major brand, minor version, then compatible brands.
  for (let at = fileType.start; at + 4 <= fileType.end; at += at === fileType.start ? 8 : 4) {
    if (isAscii(bytes, at, "avis")) return null;
  }
  let children = top;
  for (const name of ["meta", "iprp", "ipco"]) {
    const found = children.find((child) => child.name === name);
    if (found === undefined) return null;
    // meta is a full box: version and flags take 4 bytes before its children.
    const next = childBoxes(bytes, name === "meta" ? found.start + 4 : found.start, found.end);
    if (next === null) return null;
    children = next;
  }
  let width = 0;
  let height = 0;
  for (const child of children) {
    // ispe: version and flags, then width and height.
    if (child.name !== "ispe") continue;
    if (child.start + 12 > child.end) return null;
    const size = sized(u32be(bytes, child.start + 4), u32be(bytes, child.start + 8));
    if (size === null) return null;
    width = Math.max(width, size.width);
    height = Math.max(height, size.height);
  }
  return sized(width, height);
}

/**
 * Every box between `start` and `end`: name and content range. Null past 64 boxes or at a malformed
 * one, so a caller never decides on a partial list. Reads 64-bit sizes and a last box that runs to `end`.
 */
function childBoxes(bytes: Uint8Array, start: number, end: number): Array<{ name: string; start: number; end: number }> | null {
  const boxes: Array<{ name: string; start: number; end: number }> = [];
  let at = start;
  while (at < end) {
    if (boxes.length === 64 || at + 8 > end) return null;
    const name = String.fromCharCode(bytes[at + 4]!, bytes[at + 5]!, bytes[at + 6]!, bytes[at + 7]!);
    let size = u32be(bytes, at);
    let header = 8;
    if (size === 1) {
      // A 64-bit size follows the name.
      const high = u32be(bytes, at + 8);
      const low = u32be(bytes, at + 12);
      if (high < 0 || low < 0) return null;
      size = high * 0x100000000 + low;
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < header || at + size > end) return null;
    boxes.push({ name, start: at + header, end: at + size });
    at += size;
  }
  return boxes;
}
