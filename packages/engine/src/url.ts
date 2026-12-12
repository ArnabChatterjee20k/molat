// Which URLs a document may turn into live links and images. Shared by every reader, writer and
// renderer so they all accept the same set. DOM-free.
//
// Pass the exact string the browser will parse as the href or src: decode Markdown and HTML
// character references first ("javascript&#58;" looks relative until decoded). Writers must still
// escape the URL for the attribute they put it in.

const LINK_SCHEMES = new Set(["http", "https", "mailto", "tel"]);
const IMAGE_SCHEMES = new Set(["http", "https", "blob"]);
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp|avif)(?:;[a-z0-9=._-]+)*;base64,[a-z0-9+/]*={0,2}$/i;

/** The URL with what browsers ignore in a scheme removed: ASCII whitespace and control characters. */
function compact(url: string): string {
  return url.replace(/[\u0000- \u007f]/g, "");
}

/** The URL's scheme in lower case, or undefined for a relative URL. */
function schemeOf(url: string): string | undefined {
  return /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1]?.toLowerCase();
}

/** Whether a link target may be rendered as a live link: http, https, mailto, tel, or relative. */
export function isSafeLinkUrl(url: string): boolean {
  const scheme = schemeOf(compact(url));
  return scheme === undefined || LINK_SCHEMES.has(scheme);
}

/**
 * Whether an image source may be loaded: http, https, blob, relative, or a base64 data URL of a
 * raster image type. SVG data URLs are refused because they can carry script.
 */
export function isSafeImageUrl(url: string): boolean {
  const compacted = compact(url);
  const scheme = schemeOf(compacted);
  if (scheme === undefined) return true;
  if (scheme === "data") return IMAGE_DATA_URL.test(compacted);
  return IMAGE_SCHEMES.has(scheme);
}
