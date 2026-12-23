// Which images may go in a book: the formats every EPUB reader must show, told apart by their bytes.
import type { ImageBytes } from "../image.ts";
import { canonicalMime } from "../image.ts";
import { parseXml, XmlSyntaxError, type XmlElement } from "../xml.ts";

/** Longest SVG kept, in bytes: it is parsed to check it. */
const maxSvgBytes = 2 * 1024 * 1024;

/** The image's type by its own bytes, whatever its loader called it; null when a book can't hold it. */
export function bookImageMime(image: ImageBytes): string | null {
  const { bytes } = image;
  const startsWith = (signature: string, at = 0) => bytes.length >= at + signature.length && [...signature].every((char, index) => bytes[at + index] === char.charCodeAt(0));
  if (startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (startsWith("GIF87a") || startsWith("GIF89a")) return "image/gif";
  if (startsWith("RIFF") && startsWith("WEBP", 8)) return "image/webp";
  return canonicalMime(image.mime) === "image/svg+xml" && isStillSvg(bytes) ? "image/svg+xml" : null;
}

/** Whether an SVG is well formed and only draws: no script, no HTML inside, nothing loaded from outside the file. */
function isStillSvg(bytes: Uint8Array): boolean {
  if (bytes.length > maxSvgBytes) return false;
  let root: XmlElement;
  try {
    const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (/<!DOCTYPE|<\?xml-stylesheet/i.test(source) || !source.includes('http://www.w3.org/2000/svg')) return false;
    root = parseXml(source);
  } catch (error) {
    // TextDecoder throws a TypeError for bytes that are not UTF-8.
    if (error instanceof XmlSyntaxError || error instanceof TypeError) return false;
    throw error;
  }
  const localName = (name: string) => name.slice(name.indexOf(":") + 1).toLowerCase();
  if (localName(root.name) !== "svg") return false;
  const open: XmlElement[] = [root];
  while (open.length > 0) {
    const element = open.pop()!;
    if (["script", "foreignobject", "iframe"].includes(localName(element.name))) return false;
    for (const [name, value] of Object.entries(element.attrs)) {
      const local = localName(name);
      if (local.startsWith("on")) return false;
      if ((local === "href" || local === "src") && !/^\s*(#|data:image\/(png|jpeg|gif|webp)[;,])/i.test(value)) return false;
      if (/url\(\s*["']?(?!["'#\s])/i.test(value)) return false;
    }
    for (const child of element.children) {
      if (typeof child !== "string") open.push(child);
      else if (localName(element.name) === "style" && /@import|url\(\s*["']?(?!["'#\s])/i.test(child)) return false;
    }
  }
  return true;
}
