// Draws formulas as MathML, from known elements and attributes only. Loaded together with what reads the TeX, by math.ts.
import { mathAttributes, mathNamespace, mathTags, readTex, type MathNode } from "@molat/engine/math";

const tags: ReadonlySet<string> = new Set(mathTags);
const attributes: ReadonlySet<string> = new Set(mathAttributes);

/** Draws `tex` in `host`, or shows the TeX itself when it can't be drawn. Returns why it can't, or null. */
export function drawIn(host: HTMLElement, tex: string, isBlock: boolean): string | null {
  const reading = readTex(tex);
  if (!reading.ok) {
    showSource(host, tex, reading.problem, isBlock);
    return reading.problem;
  }
  const doc = host.ownerDocument;
  const root = doc.createElementNS(mathNamespace, "math");
  root.setAttribute("class", "molat-formula");
  if (isBlock) root.setAttribute("display", "block");
  root.append(elementOf(reading.math, doc));
  host.removeAttribute("title");
  host.replaceChildren(root);
  return null;
}

function elementOf(node: MathNode, doc: Document): Element {
  if (!tags.has(node.tag)) throw new Error(`"${node.tag}" is no part of a formula.`);
  const element = doc.createElementNS(mathNamespace, node.tag);
  for (const [name, value] of Object.entries(node.attributes ?? {})) if (attributes.has(name)) element.setAttribute(name, value);
  if (node.text !== undefined) element.textContent = node.text;
  else element.append(...(node.children ?? []).map((child) => elementOf(child, doc)));
  return element;
}

/** Shows a formula as its TeX: in a line of text the reason is a tooltip, in a block it is under it. */
function showSource(host: HTMLElement, tex: string, problem: string, isBlock: boolean): void {
  const doc = host.ownerDocument;
  const source = doc.createElement("code");
  source.className = "molat-math-source";
  source.textContent = tex.trim() === "" ? "Empty equation" : tex;
  source.dataset.problem = "";
  host.replaceChildren(source);
  if (!isBlock) host.title = problem;
  else {
    const note = doc.createElement("div");
    note.className = "molat-math-note";
    note.textContent = problem;
    host.append(note);
  }
}
