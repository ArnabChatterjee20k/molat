// Formulas as code holding their TeX, for formats Molat can't draw math in.
import type { Block, Inline, TextRun } from "../model.ts";

/** An inline formula as code with its TeX and the formula's marks; null for any other inline. */
export function mathAsCode(inline: Inline): TextRun | null {
  if ("text" in inline || inline.type !== "math") return null;
  const marks = inline.marks ?? [];
  return { text: texOf(inline.attrs), marks: marks.some((mark) => mark.type === "code") ? marks : [...marks, { type: "code" }] };
}

/** An equation as a code block with its TeX. */
export function mathBlockAsCode(block: Block): Block {
  const { attrs, ...rest } = block;
  const tex = texOf(attrs);
  return { ...rest, type: "code_block", content: tex ? [{ text: tex }] : [] };
}

/** The TeX of a formula; "" when a document made in code has none. */
export function texOf(attrs: Block["attrs"]): string {
  return typeof attrs?.tex === "string" ? attrs.tex : "";
}
