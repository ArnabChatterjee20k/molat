// The formulas of one document, written as MathML for a file or a page.
import { mathMarkup } from "./mathml.ts";
import { readTex } from "./read-tex.ts";

/** The most MathML one document gets, in characters: tens of thousands of ordinary formulas. A formula can be 80 times as long drawn as in TeX. */
export const maxDrawnMath = 10_000_000;

/** Draws the formulas of one document, up to maxDrawnMath in all. */
export class DrawnMath {
  #left = maxDrawnMath;

  /** `tex` as MathML, or null when it can't be drawn or the document has had its share: its TeX is shown then. */
  markup(tex: string, isBlock: boolean): string | null {
    if (this.#left <= 0) return null;
    const reading = readTex(tex);
    if (!reading.ok) return null;
    const markup = mathMarkup(reading.math, tex, isBlock);
    this.#left -= markup.length;
    return this.#left < 0 ? null : markup;
  }
}
