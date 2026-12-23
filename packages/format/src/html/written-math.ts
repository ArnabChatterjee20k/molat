// Formulas in the HTML we write: MathML with their TeX beside it.
import type { DrawnMath } from "@molat/engine/math";
import { escapeHtmlText } from "../tags.ts";

/** `tex` drawn as MathML, or as its source when it can't be drawn or there is nothing to draw it with. Readers of ours take it from the attrs instead. */
export function mathHtml(tex: string, isBlock: boolean, drawn: DrawnMath | null): string {
  return drawn?.markup(tex, isBlock) ?? `<code>${escapeHtmlText(tex)}</code>`;
}
