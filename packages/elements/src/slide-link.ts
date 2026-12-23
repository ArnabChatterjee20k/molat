import { findPlace, type Doc } from "@molat/engine";
import type { Slide } from "@molat/present";

/** The index of the slide that shows the block a clicked link leads to, or null when it was no such link. */
export function linkedSlide(event: MouseEvent, doc: Doc, slides: readonly Slide[]): number | null {
  const href = (event.target as Element | null)?.closest?.("a[href]")?.getAttribute("href");
  if (!href?.startsWith("#")) return null;
  let id = href.slice(1);
  try {
    id = decodeURIComponent(id);
  } catch {
    // Not percent-encoded: the id as it is.
  }
  for (let place = findPlace(doc, id); place?.parentId != null; place = findPlace(doc, id)) id = place.parentId;
  const index = slides.findIndex((slide) => slide.blockIds.includes(id));
  return index === -1 ? null : index;
}
