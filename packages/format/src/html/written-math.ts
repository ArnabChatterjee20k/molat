// Formulas in the HTML we write: MathML with their TeX beside it.
import { mathMarkup, readTex } from "@molat/engine/math";
import { escapeHtmlText } from "../tags.ts";

/** `tex` drawn as MathML, or as its source when it can't be drawn. Readers of ours take it from the attrs instead. */
export function mathHtml(tex: string, isBlock: boolean): string {
  const reading = readTex(tex);
  return reading.ok ? mathMarkup(reading.math, tex, isBlock) : `<code>${escapeHtmlText(tex)}</code>`;
}
