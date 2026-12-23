// Videos, sounds and files to download: the address that may be opened, and the name each is shown under.
import { imageCaption } from "./image.ts";
import type { Attrs, Block } from "./model.ts";
import { decodeCharacterReferences, isSafeHref, isSafeSrc } from "./url.ts";

/** The blocks that hold a file other than a picture, and what each is called on screen. The types are long so that they aren't those of an app's own blocks. */
export const mediaTypes = Object.freeze({ video_player: "Video", audio_player: "Audio", file_download: "File" });
export type MediaType = keyof typeof mediaTypes;

/** The longest name shown. A longer one is cut in its middle, so its start and its extension stay in sight. */
const MAX_NAME_LENGTH = 200;
const KEPT_END = 40;
/** The longest address a name is read from. */
const MAX_NAMED_ADDRESS = 4096;

export function isMediaType(type: string): type is MediaType {
  return Object.hasOwn(mediaTypes, type);
}

/**
 * Whether a video, a sound or a file may be opened from this address: http, https, blob, or relative (not a network
 * path), as written and with character references decoded. No `data:` address, which can hold a page of its own.
 */
export function isSafeMediaSrc(src: string): boolean {
  const isData = (url: string) => /^data:/i.test(url.replace(/[\u0000- \u007f]/g, ""));
  return isSafeSrc(src) && !isData(src) && !isData(decodeCharacterReferences(src));
}

/** The address of a media block, or null when it has none that may be opened. */
export function mediaSrc(attrs: Attrs | undefined): string | null {
  const src = attrs && Object.hasOwn(attrs, "src") ? attrs.src : undefined;
  return typeof src === "string" && src !== "" && isSafeMediaSrc(src) ? src : null;
}

/**
 * The name a media block is shown and saved under: the one it was given, else the end of its address, else "". What
 * could make a name read as another is taken out: control and text-direction characters, invisible ones, runs of
 * spaces, and slashes.
 */
export function mediaName(attrs: Attrs | undefined): string {
  const name = attrs && Object.hasOwn(attrs, "name") ? attrs.name : undefined;
  const given = typeof name === "string" ? plainName(name) : "";
  if (given) return given;
  const src = mediaSrc(attrs);
  return src === null || src.length > MAX_NAMED_ADDRESS ? "" : plainName(lastPathPart(src));
}

function plainName(name: string): string {
  // Far more than is shown, so the work stays small however long the name is.
  const start = name.length > 2 * MAX_NAMED_ADDRESS ? name.slice(0, MAX_NAMED_ADDRESS) + name.slice(-MAX_NAMED_ADDRESS) : name;
  const plain = start.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").replace(/[\p{Cf}\p{Cs}\u115f\u1160\u3164\uffa0]+/gu, "").replace(/[\\/]+/g, "_").replace(/\s+/g, " ").trim();
  const characters = [...plain];
  if (characters.length <= MAX_NAME_LENGTH) return plain;
  return `${characters.slice(0, MAX_NAME_LENGTH - KEPT_END - 1).join("")}…${characters.slice(-KEPT_END).join("")}`;
}

function lastPathPart(src: string): string {
  const path = src.replace(/[?#].*$/s, "").replace(/^[a-z][a-z0-9+.-]*:[\\/]*[^\\/]*/i, "");
  const part = path.slice(path.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** A file's size in words ("1.2 MB"), or "" when the block doesn't say. */
export function mediaSize(attrs: Attrs | undefined): string {
  const size = attrs && Object.hasOwn(attrs, "size") ? attrs.size : undefined;
  if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return "";
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let value = size;
  let unit = 0;
  while (value >= 999.5 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10} ${size === 1 ? "byte" : units[unit]}`;
}

/**
 * A media block as a line of text, for what can't play or hold a file (PDF, slides, books): what it is and its name,
 * linked to it, then its size and caption.
 */
export function mediaAsText(block: Block): Block {
  const { attrs } = block;
  const label = isMediaType(block.type) ? mediaTypes[block.type] : "File";
  const src = mediaSrc(attrs);
  const name = mediaName(attrs);
  const text = name ? `${label}: ${name}` : label;
  const rest = [mediaSize(attrs), imageCaption(attrs)].filter((part) => part !== "").map((part) => ` · ${part}`).join("");
  return {
    id: block.id,
    type: "paragraph",
    content: [src !== null && isSafeHref(src) ? { text, marks: [{ type: "link", attrs: { href: src } }] } : { text }, ...(rest ? [{ text: rest }] : [])],
  };
}
