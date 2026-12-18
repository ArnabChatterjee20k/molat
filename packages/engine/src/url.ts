// Which URLs a document may turn into live links and images. Shared by every reader, writer and
// renderer so they all accept the same set. DOM-free.
//
// isSafeLinkUrl and isSafeImageUrl take the exact string the browser will parse as the href or src:
// decode Markdown and HTML character references first ("javascript&#58;" looks relative until
// decoded). isSafeHref and isSafeSrc do that for a URL that may still hold references (typed by a
// person, or left literal by a parser). Writers must still escape the URL for the attribute they
// put it in.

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

/**
 * Whether a scheme-less URL is a network path: it starts with two slashes or backslashes, in any mix,
 * so a browser reads it as another host (`//host`, `\\host`, `/\host`). Read as the URL parser reads
 * it: leading and trailing C0 controls and spaces are trimmed, and tabs and newlines are dropped
 * anywhere. Percent-encoded separators ("%5C%5Chost") are not decoded by the parser at this point, so
 * they stay a relative path. One pass over the leading part only.
 */
function isNetworkPath(url: string): boolean {
  let separators = 0;
  for (let index = 0; index < url.length; index++) {
    const code = url.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (separators === 0 && code <= 0x20) continue;
    if (code !== 0x2f && code !== 0x5c) return false;
    if (++separators === 2) return true;
  }
  return false;
}

/**
 * Whether a link target may be rendered as a live link: http, https, mailto, tel, or relative. A
 * relative target is a path, query or fragment on this page's host; `//host` and `\\host` are not.
 */
export function isSafeLinkUrl(url: string): boolean {
  const scheme = schemeOf(compact(url));
  return scheme === undefined ? !isNetworkPath(url) : LINK_SCHEMES.has(scheme);
}

/**
 * Whether an image source may be loaded: http, https, blob, relative (not a network path), or a base64 data URL of a
 * raster image type. SVG data URLs are refused because they can carry script.
 */
export function isSafeImageUrl(url: string): boolean {
  const compacted = compact(url);
  const scheme = schemeOf(compacted);
  if (scheme === undefined) return !isNetworkPath(url);
  if (scheme === "data") return IMAGE_DATA_URL.test(compacted);
  return IMAGE_SCHEMES.has(scheme);
}

/** Whether a link href may be kept: safe as written and with character references decoded. */
export function isSafeHref(href: string): boolean {
  return isSafeLinkUrl(href) && isSafeLinkUrl(decodeCharacterReferences(href));
}

/** Whether an image src may be kept: safe as written and with character references decoded. */
export function isSafeSrc(src: string): boolean {
  return isSafeImageUrl(src) && isSafeImageUrl(decodeCharacterReferences(src));
}

/**
 * Numeric and the named character references for ASCII punctuation (every one that can appear in a
 * URL: scheme and path separators, `@`, `?`, `#`, brackets, and so on), decoded the way
 * a browser does in an attribute: any letter case, any number of digits (so leading zeros cannot hide
 * one), and zero, surrogate or out-of-range code points as U+FFFD. `;` is optional for numeric
 * references and for `amp`; every other name needs it, so `foo&colon=bar` stays a relative URL. (`quot`,
 * `lt` and `gt` are on HTML's legacy list too; they are decoded only with their `;`.) One pass.
 */
export function decodeCharacterReferences(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(referencePattern, (whole, hex?: string, decimal?: string, named?: string, legacy?: string) => {
    const name = named ?? legacy;
    if (name) return namedReferences.get(name.toLowerCase()) ?? whole;
    const code = codePointOf(hex ?? decimal!, hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "\ufffd";
  });
}

/** The value of a run of digits, or Infinity when it has more significant digits than any code point needs. */
function codePointOf(digits: string, radix: 16 | 10): number {
  const significant = digits.replace(/^0+/, "");
  return significant.length > 7 ? Infinity : significant === "" ? 0 : parseInt(significant, radix);
}

const namedReferences = new Map([
  ["colon", ":"], ["sol", "/"], ["bsol", "\\"], ["tab", "\t"], ["newline", "\n"], ["amp", "&"],
  ["plus", "+"], ["period", "."], ["num", "#"], ["quest", "?"], ["percnt", "%"],
  ["commat", "@"], ["excl", "!"], ["quot", '"'], ["dollar", "$"], ["apos", "'"], ["lpar", "("], ["rpar", ")"],
  ["ast", "*"], ["comma", ","], ["semi", ";"], ["lt", "<"], ["equals", "="], ["gt", ">"],
  ["lsqb", "["], ["lbrack", "["], ["rsqb", "]"], ["rbrack", "]"], ["hat", "^"], ["lowbar", "_"],
  ["grave", "`"], ["lcub", "{"], ["lbrace", "{"], ["rcub", "}"], ["rbrace", "}"], ["verbar", "|"], ["vert", "|"],
]);

// Every name above needs its `;`, except `amp`, which is also read without one.
const referencePattern = new RegExp(`&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|(${[...namedReferences.keys()].filter((name) => name !== "amp").join("|")});|(amp);?)`, "gi");
