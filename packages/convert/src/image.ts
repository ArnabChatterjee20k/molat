// Image bytes: data URLs, file extensions, pixel sizes read from file headers, and which images a document loads.
import type { Block } from "@molat/engine";
import { isExportableImageSrc } from "./url.ts";

/** An image's file contents and MIME type, e.g. `image/png`. */
export interface ImageBytes {
  readonly bytes: Uint8Array;
  readonly mime: string;
}

const extensionByMime: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/x-emf": "emf",
  "image/x-wmf": "wmf",
};

/** Other names in use for the same formats. */
const mimeAliases: Readonly<Record<string, string>> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "image/x-png": "image/png",
  "image/x-ms-bmp": "image/bmp",
};

/** The standard MIME type for a format, e.g. `image/jpg` → `image/jpeg`. */
export function canonicalMime(mime: string): string {
  const lower = mime.toLowerCase();
  return Object.hasOwn(mimeAliases, lower) ? mimeAliases[lower]! : lower;
}

export function extensionOf(mime: string): string | undefined {
  const canonical = canonicalMime(mime);
  return Object.hasOwn(extensionByMime, canonical) ? extensionByMime[canonical] : undefined;
}

export function mimeOfExtension(extension: string): string {
  const lower = extension.toLowerCase();
  if (lower === "jpg") return "image/jpeg";
  if (lower === "tif") return "image/tiff";
  for (const [mime, ext] of Object.entries(extensionByMime)) if (ext === lower) return mime;
  return "application/octet-stream";
}

/** The type of a picture browsers show, by its first bytes; null for any other bytes, and for SVG, which has no fixed start. */
export function pictureMimeOfBytes(bytes: Uint8Array): string | null {
  const startsWith = (signature: string, at = 0) => bytes.length >= at + signature.length && [...signature].every((char, index) => bytes[at + index] === char.charCodeAt(0));
  if (startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (startsWith("GIF87a") || startsWith("GIF89a")) return "image/gif";
  if (startsWith("RIFF") && startsWith("WEBP", 8)) return "image/webp";
  return null;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function toDataUrl(image: ImageBytes): string {
  return `data:${image.mime};base64,${toBase64(image.bytes)}`;
}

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

/** Pixel size from a PNG, GIF or JPEG header; null when the format is unknown or the header is cut short. */
export function pixelSizeOf(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      const marker = bytes[offset + 1]!;
      const segmentLength = view.getUint16(offset + 2);
      // Start-of-frame markers carry the size; C4, C8 and CC are other tables.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: view.getUint16(offset + 7), height: view.getUint16(offset + 5) };
      }
      offset += 2 + segmentLength;
    }
  }
  return null;
}

/** How many images an exporter's `loadImage` fetches at once. */
export const imageLoadConcurrency = 4;

/** The distinct `src` of every image block that may be loaded or linked, in document order. */
export function imageSourcesOf(blocks: readonly Block[]): string[] {
  const sources = new Set<string>();
  const collect = (list: readonly Block[]) => {
    for (const block of list) {
      const src = block.attrs?.src;
      if (block.type === "image" && typeof src === "string" && src && isLoadableImageSrc(src)) sources.add(src);
      if (block.children) collect(block.children);
    }
  };
  collect(blocks);
  return [...sources];
}

/** Whether an image block's `src` may be loaded or linked. `data:` sources are only ever embedded, so they always go to the loader. */
function isLoadableImageSrc(src: string): boolean {
  return /^data:/i.test(src) || isExportableImageSrc(src);
}

export async function mapWithLimit<T, R>(items: readonly T[], limit: number, map: (item: T) => R | Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await map(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
