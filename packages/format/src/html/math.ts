// The TeX that MathML from elsewhere carries. Apart from what writes MathML (written-math.ts): an editor's page reads HTML
// pasted into it, and must not load the whole TeX reader for that.
import { isTag, type Element } from "domhandler";

/** The TeX a `<math>` element says it was made from (KaTeX, MathJax, Wikipedia and Pandoc write it), or null. One pass over the element. */
export function texOfMath(math: Element): string | null {
  const pending = [...math.children].reverse();
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (!isTag(node)) continue;
    if (node.name === "annotation" && /^(?:application|text)\/x-(?:la)?tex$/i.test(node.attribs.encoding ?? "")) {
      // Unescaped, a `<` in the TeX became a tag, and part of the TeX is gone.
      if (node.children.some(isTag)) return null;
      const tex = node.children.map((child) => (child.type === "text" ? child.data : "")).join("").trim();
      return tex === "" ? null : withoutStyleWrapper(tex);
    }
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
  }
  return null;
}

/** Whether an element has any text in it. */
export function hasText(element: Element): boolean {
  const pending = [...element.children];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.type === "text" && node.data.trim() !== "") return true;
    if (isTag(node)) for (const child of node.children) pending.push(child);
  }
  return false;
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
