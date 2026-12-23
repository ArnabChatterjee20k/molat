// MathML as plain data, and as markup. Everything in it comes from the lists here and from read-tex.ts: no element
// or attribute name is ever taken from the TeX.

/** The elements a formula is made of. */
export const mathTags = ["mrow", "mi", "mn", "mo", "mtext", "mspace", "mfrac", "msqrt", "mroot", "mstyle", "msub", "msup", "msubsup", "munder", "mover", "munderover", "mtable", "mtr", "mtd", "mphantom", "menclose"] as const;
export type MathTag = (typeof mathTags)[number];

/** The attributes they may have. None holds an address or runs anything. */
export const mathAttributes = [
  "mathvariant", "stretchy", "fence", "symmetric", "minsize", "maxsize", "lspace", "rspace", "movablelimits", "largeop", "accent", "accentunder", "linethickness", "width", "displaystyle", "scriptlevel", "columnalign", "columnspacing", "notation",
] as const;
export type MathAttribute = (typeof mathAttributes)[number];

export interface MathNode {
  readonly tag: MathTag;
  readonly attributes?: Readonly<Partial<Record<MathAttribute, string>>>;
  /** The characters of a leaf (`mi`, `mn`, `mo`, `mtext`). */
  readonly text?: string;
  readonly children?: readonly MathNode[];
}

export const mathNamespace = "http://www.w3.org/1998/Math/MathML";

/** What browsers need as CSS for attributes they don't draw. Written as `style`, as a file read elsewhere has no stylesheet of ours. */
function styleOf({ tag, attributes }: MathNode, isAligned: boolean): string {
  if (tag === "menclose") return "border:1px solid;padding:0.2em 0.3em";
  if (tag !== "mtd") return "";
  return [attributes?.columnalign && `text-align:${attributes.columnalign}`, isAligned && "padding-inline:0"].filter(Boolean).join(";");
}

const escaped = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A formula as MathML markup for HTML and XHTML alike, with its TeX beside it for whoever reads the file next. */
export function mathMarkup(math: MathNode, tex: string, isBlock: boolean): string {
  const write = (node: MathNode, isAligned: boolean): string => {
    const style = styleOf(node, isAligned);
    const attributes = Object.entries(node.attributes ?? {}).map(([name, value]) => ` ${name}="${escaped(value)}"`).join("");
    const isTight = node.tag === "mtable" ? node.attributes?.columnspacing === "0em" : node.tag === "mtr" && isAligned;
    const inner = node.text === undefined ? (node.children ?? []).map((child) => write(child, isTight)).join("") : escaped(node.text);
    return `<${node.tag}${attributes}${style && ` style="${style}"`}>${inner}</${node.tag}>`;
  };
  return `<math xmlns="${mathNamespace}"${isBlock ? ' display="block"' : ""}><semantics>${write(math, false)}<annotation encoding="application/x-tex">${escaped(tex)}</annotation></semantics></math>`;
}
