// Which images may go in a book: the formats every EPUB reader must show, told apart by their bytes.
import type { ImageBytes } from "../image.ts";
import { canonicalMime, pictureMimeOfBytes } from "../image.ts";
import { bookSvg } from "./svg.ts";

/** The image as the book holds it, its type told by its own bytes, whatever its loader called it; null when a book can't hold it. */
export function bookImage(image: ImageBytes): ImageBytes | null {
  const { bytes } = image;
  const mime = pictureMimeOfBytes(bytes);
  if (mime) return { bytes, mime };
  const svg = canonicalMime(image.mime) === "image/svg+xml" ? bookSvg(bytes) : null;
  return svg && { bytes: svg, mime: "image/svg+xml" };
}
