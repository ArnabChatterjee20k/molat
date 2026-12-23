// Which images may go in a book: the formats every EPUB reader must show, told apart by their bytes.
import type { ImageBytes } from "../image.ts";
import { canonicalMime } from "../image.ts";
import { bookSvg } from "./svg.ts";

/** The image as the book holds it, its type told by its own bytes, whatever its loader called it; null when a book can't hold it. */
export function bookImage(image: ImageBytes): ImageBytes | null {
  const { bytes } = image;
  const startsWith = (signature: string, at = 0) => bytes.length >= at + signature.length && [...signature].every((char, index) => bytes[at + index] === char.charCodeAt(0));
  if (startsWith("\x89PNG\r\n\x1a\n")) return { bytes, mime: "image/png" };
  if (startsWith("\xff\xd8\xff")) return { bytes, mime: "image/jpeg" };
  if (startsWith("GIF87a") || startsWith("GIF89a")) return { bytes, mime: "image/gif" };
  if (startsWith("RIFF") && startsWith("WEBP", 8)) return { bytes, mime: "image/webp" };
  const svg = canonicalMime(image.mime) === "image/svg+xml" ? bookSvg(bytes) : null;
  return svg && { bytes: svg, mime: "image/svg+xml" };
}
