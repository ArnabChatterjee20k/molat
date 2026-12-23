// What a Word file holds that the document has no place for, reported so nobody has to compare the two to find out.
import { type XmlElement } from "../xml.ts";

/** Something of a Word file that isn't in the document made from it. */
export interface DocxLeftOut {
  readonly kind: "header" | "footer" | "chart" | "diagram" | "picture" | "drawing" | "embedded_document";
  /** The text it holds, its paragraphs on lines of their own; for a picture its description. Empty when it has none. */
  readonly text: string;
}

/** Things reported for one file at most. */
const maxLeftOut = 1_000;
/** Characters of text reported for each, at most. */
const maxLeftOutText = 10_000;

/** Collects what is left out, each part of the file once. */
export class LeftOut {
  readonly items: DocxLeftOut[] = [];
  readonly #parts = new Set<string>();

  add(kind: DocxLeftOut["kind"], text: string): void {
    if (this.items.length < maxLeftOut) this.items.push({ kind, text: text.trim().slice(0, maxLeftOutText) });
  }

  /** Whether a part has yet to be read for this; a file can name the same one many times. */
  isNewPart(path: string): boolean {
    if (this.#parts.has(path)) return false;
    this.#parts.add(path);
    return true;
  }
}

/** The text of WordprocessingML or DrawingML, one line per paragraph. */
export function plainTextOf(root: XmlElement): string {
  const pieces: string[] = [];
  const visit = (element: XmlElement): void => {
    if (element.name === "w:t" || element.name === "a:t") for (const node of element.children) if (typeof node === "string") pieces.push(node);
    if (element.name === "w:tab" || element.name === "w:ptab") pieces.push("\t");
    // The second form of the same content, for older versions of Word.
    if (element.name === "mc:Fallback") return;
    for (const node of element.children) if (typeof node !== "string") visit(node);
    if (element.name === "w:p" || element.name === "a:p" || element.name === "w:br") pieces.push("\n");
  };
  visit(root);
  return pieces.join("").replace(/\n{2,}/g, "\n").trim();
}
