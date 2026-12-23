// Formulas in HTML: written as MathML with their TeX beside it, and read from the TeX that MathML from elsewhere carries.
import { mathMarkup, readTex } from "@molat/engine/math";
import { isTag, type Element } from "domhandler";
import { escapeHtmlText } from "../tags.ts";

/** `tex` drawn as MathML, or as its source when it can't be drawn. Readers of ours take it from the attrs instead. */
export function mathHtml(tex: string, isBlock: boolean): string {
  const reading = readTex(tex);
  return reading.ok ? mathMarkup(reading.math, tex, isBlock) : `<code>${escapeHtmlText(tex)}</code>`;
}

/** The TeX a `<math>` element says it was made from (KaTeX, MathJax, Wikipedia and Pandoc write it), or null. One pass over the element. */
export function texOfMath(math: Element): string | null {
  const pending = [...math.children].reverse();
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (!isTag(node)) continue;
    if (node.name === "annotation" && /^(?:application|text)\/x-(?:la)?tex$/i.test(node.attribs.encoding ?? "")) {
      const tex = node.children.map((child) => (child.type === "text" ? child.data : "")).join("").trim();
      return tex === "" ? null : withoutStyleWrapper(tex);
    }
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
  }
  return null;
}

/** Wikipedia writes `{\displaystyle …}` around every formula. */
function withoutStyleWrapper(tex: string): string {
  const start = "{\\displaystyle ";
  if (!tex.startsWith(start) || !tex.endsWith("}")) return tex;
  let open = 0;
  for (let i = 0; i < tex.length; i++) {
    if (tex[i] === "\\") i++;
    else if (tex[i] === "{") open++;
    // The braces are a wrapper only when the last one closes the first.
    else if (tex[i] === "}" && --open === 0 && i < tex.length - 1) return tex;
  }
  return tex.slice(start.length, -1).trim() || tex;
}
