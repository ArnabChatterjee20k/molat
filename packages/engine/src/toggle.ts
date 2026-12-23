// Toggles: a title line with blocks under it that a reader shows and hides. Its first child is the title, whatever block
// that is, so no edit can leave a toggle without one. Whether it is open is each reader's own and never in the document.
import type { Block } from "./model.ts";

export const TOGGLE = "toggle";

/** A toggle's title and the blocks under it. */
export function partsOfToggle(toggle: Block): { readonly title: Block | undefined; readonly body: readonly Block[] } {
  const [title, ...body] = toggle.children ?? [];
  return { title, body };
}
