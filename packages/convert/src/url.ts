// Which link targets and image sources the writers may put in a file and the readers may take from
// one: the engine's isSafeHref / isSafeSrc, the same check every package uses (safe as written and
// with character references decoded). That check also refuses a scheme-less network path
// (`//host/share`, `\\host\share`), which Word and PowerPoint would resolve outside the page (#239).
import { isSafeHref, isSafeSrc } from "@molat/engine";

/** Whether a link's href may be written as a hyperlink. */
export function isExportableHref(href: string): boolean {
  return isSafeHref(href);
}

/** Whether an image's src may be handed to the loader or linked. */
export function isExportableImageSrc(src: string): boolean {
  return isSafeSrc(src);
}
