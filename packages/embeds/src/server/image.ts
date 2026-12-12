import type { EmbedProvider } from "../provider.ts";
import { defaultProviders } from "../providers/index.ts";
import { UnfurlError, fetchPublic, type FetchPolicy } from "./fetch.ts";

/** Raster formats an image proxy passes on. SVG is left out: it can carry script. */
export const IMAGE_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];

/** What servers send for those formats, including the common misspelling of JPEG. */
const ACCEPTED_TYPES: readonly string[] = [...IMAGE_TYPES, "image/jpg", "image/pjpeg"];

/** An image as fetched: its real type, read from its first bytes, and its bytes. */
export interface PublicImage {
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

/**
 * The image type the bytes start with, or null. Decides what the proxy serves, whatever the
 * upstream Content-Type said, so a page can't pass HTML or SVG off as an image.
 */
export function imageTypeOf(bytes: Uint8Array): string | null {
  const startsWith = (offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value);
  const ascii = (offset: number, text: string) => startsWith(offset, ...Array.from(text, (char) => char.charCodeAt(0)));
  if (startsWith(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (startsWith(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(4, "ftypavif") || ascii(4, "ftypavis")) return "image/avif";
  return null;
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
 * Fetches an image through `fetchPublic`, with the same address checks as every other request.
 * Throws `UnfurlError("unsupported-content")` when the bytes are not PNG, JPEG, GIF, WebP or AVIF.
 */
export async function fetchImage(url: URL, policy: FetchPolicy = {}): Promise<PublicImage> {
  const response = await fetchPublic(url, { accept: ACCEPTED_TYPES, as: "bytes" }, policy);
  const contentType = imageTypeOf(response.bytes);
  if (contentType === null) throw new UnfurlError("unsupported-content", "Not a PNG, JPEG, GIF, WebP or AVIF image");
  return { contentType, bytes: response.bytes };
}
