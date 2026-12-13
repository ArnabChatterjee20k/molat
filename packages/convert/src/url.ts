// Which link targets and image sources the writers may put in a file and the readers may take from
// one. Word and PowerPoint resolve them outside the page, so each one must pass the engine's check
// both as written and with character references decoded, and must not name another host without a
// scheme.
import { isSafeImageUrl, isSafeLinkUrl } from "@molat/engine";

/** Whether a link's href may be written as a hyperlink. */
export function isExportableHref(href: string): boolean {
  return [href, decodeCharacterReferences(href)].every((form) => isSafeLinkUrl(form) && !isNetworkPath(form));
}

/** Whether an image's src may be handed to the loader or linked. */
export function isExportableImageSrc(src: string): boolean {
  return [src, decodeCharacterReferences(src)].every((form) => isSafeImageUrl(form) && !isNetworkPath(form));
}

/** Whether the URL names another host without a scheme: `//host/share` or `\\host\share`. */
function isNetworkPath(url: string): boolean {
  return /^[\\/]{2}/.test(url.replace(/[\u0000- \u007f]/g, ""));
}

/**
 * Numeric and the few named character references that can spell a scheme or path separator. Like a
 * browser, it takes any number of digits (so leading zeros cannot hide a reference) and turns zero,
 * surrogate and out-of-range code points into U+FFFD.
 */
function decodeCharacterReferences(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|(colon|sol|bsol|tab|newline|amp|plus|period));?/gi, (whole, hex?: string, decimal?: string, name?: string) => {
    if (name) return namedReferences.get(name.toLowerCase()) ?? whole;
    const code = codePointOf(hex ?? decimal!, hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : "�";
  });
}

/** The value of a run of digits, or Infinity when it has more significant digits than any code point needs. */
function codePointOf(digits: string, radix: 16 | 10): number {
  const significant = digits.replace(/^0+/, "");
  return significant.length > 7 ? Infinity : significant === "" ? 0 : parseInt(significant, radix);
}

const namedReferences = new Map([["colon", ":"], ["sol", "/"], ["bsol", "\\"], ["tab", "\t"], ["newline", "\n"], ["amp", "&"], ["plus", "+"], ["period", "."]]);
