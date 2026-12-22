// Short pieces of document text for labels and placeholders, cut without reading more than they show.
import type { Block } from "@molat/engine";

/** `text` cut to at most `max` characters, with an ellipsis when cut. */
export function shownText(text: unknown, max: number): string {
  const full = String(text);
  if (full.length <= max) return full;
  let end = max;
  // Don't leave half of a surrogate pair behind.
  const last = full.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${full.slice(0, end)}…`;
}

/**
 * The start of the text in a block and the blocks inside it, at most `max` characters (then an
 * ellipsis). Stops reading once it has enough, and doesn't trust the block's shape.
 */
export function textPreview(block: Block, max: number): string {
  let text = "";
  const pending: unknown[] = [block];
  while (pending.length > 0 && text.length <= max) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null) continue;
    const { content, children } = current as { content?: unknown; children?: unknown };
    if (Array.isArray(content)) {
      // Text from separate blocks reads as separate words.
      let needsSpace = text !== "" && !/\s$/.test(text);
      for (const inline of content) {
        if (text.length > max) break;
        const run = (inline as { text?: unknown } | null)?.text;
        if (typeof run !== "string" || run === "") continue;
        if (needsSpace) text += " ";
        needsSpace = false;
        // At least one character past a separator, so text cut there still gets its ellipsis.
        text += run.slice(0, Math.max(1, max + 1 - text.length));
      }
    }
    if (Array.isArray(children)) for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
  }
  return shownText(text.trim(), max);
}
