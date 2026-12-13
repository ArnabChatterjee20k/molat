// Which link targets and image sources the writers may put in a file and the readers may take from
// one: the engine's isSafeHref / isSafeSrc, the same check every package uses (safe as written and
// with character references decoded). Word and PowerPoint resolve a target outside the page, so it
// also must not name another host without a scheme (#239), as written or decoded.
import { decodeCharacterReferences, isSafeHref, isSafeSrc } from "@molat/engine";

/** Whether a link's href may be written as a hyperlink. */
export function isExportableHref(href: string): boolean {
  return isSafeHref(href) && !isNetworkPath(href);
}

/** Whether an image's src may be handed to the loader or linked. */
export function isExportableImageSrc(src: string): boolean {
  return isSafeSrc(src) && !isNetworkPath(src);
}

/** Whether the URL, as written or decoded, names another host without a scheme: `//host/share` or `\\host\share`. */
function isNetworkPath(url: string): boolean {
  return [url, decodeCharacterReferences(url)].some((form) => /^[\\/]{2}/.test(form.replace(/[\u0000- \u007f]/g, "")));
}
