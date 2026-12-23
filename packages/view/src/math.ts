// Formulas: TeX drawn as MathML. What reads the TeX is loaded with the first formula, and until then, or when it
// can't read it, the formula shows as its TeX.
import type { MathNode } from "@molat/engine/math";
import type { AtomRenderer, BlockRenderer } from "./render.ts";

/** The type of a formula on a line of its own. */
export const MATH_BLOCK = "math_block";
/** The type of a formula in a line of text. */
export const INLINE_MATH = "math";

type MathReader = typeof import("@molat/engine/math");

let reader: MathReader | null = null;
let loading: Promise<MathReader> | null = null;

/** Loads what draws formulas. A load that fails is tried again by the next formula drawn. */
export function loadMath(): Promise<MathReader> {
  loading ??= import("@molat/engine/math").then(
    (loaded) => (reader = loaded),
    (error: unknown) => {
      loading = null;
      throw error;
    },
  );
  return loading;
}

/** Which drawing of an element is the latest, so an older one that waited for the reader is dropped. */
const latest = new WeakMap<HTMLElement, string>();

/** Draws `tex` in `host`, now or as soon as formulas can be drawn. Resolves to why it can't be drawn, or null. */
export async function drawMath(host: HTMLElement, tex: string, isBlock: boolean): Promise<string | null> {
  latest.set(host, tex);
  if (reader) return draw(host, tex, isBlock, reader);
  showSource(host, tex, null, isBlock);
  const loaded = await loadMath();
  return latest.get(host) === tex ? draw(host, tex, isBlock, loaded) : null;
}

function draw(host: HTMLElement, tex: string, isBlock: boolean, math: MathReader): string | null {
  const reading = math.readTex(tex);
  if (!reading.ok) {
    showSource(host, tex, reading.problem, isBlock);
    return reading.problem;
  }
  const doc = host.ownerDocument;
  const tags: ReadonlySet<string> = new Set(math.mathTags);
  const attributes: ReadonlySet<string> = new Set(math.mathAttributes);
  const build = (node: MathNode): Element => {
    if (!tags.has(node.tag)) throw new Error(`"${node.tag}" is no part of a formula.`);
    const element = doc.createElementNS(math.mathNamespace, node.tag);
    for (const [name, value] of Object.entries(node.attributes ?? {})) if (attributes.has(name)) element.setAttribute(name, value);
    if (node.text !== undefined) element.textContent = node.text;
    else element.append(...(node.children ?? []).map(build));
    return element;
  };
  const root = doc.createElementNS(math.mathNamespace, "math");
  root.setAttribute("class", "molat-formula");
  if (isBlock) root.setAttribute("display", "block");
  root.append(build(reading.math));
  host.removeAttribute("title");
  host.replaceChildren(root);
  return null;
}

/** Shows a formula as its TeX: in a line of text the reason is a tooltip, in a block it is under it. */
function showSource(host: HTMLElement, tex: string, problem: string | null, isBlock: boolean): void {
  const doc = host.ownerDocument;
  const source = doc.createElement("code");
  source.className = "molat-math-source";
  source.textContent = tex.trim() === "" ? "Empty equation" : tex;
  if (problem) source.dataset.problem = "";
  host.replaceChildren(source);
  if (!problem) return;
  if (!isBlock) host.title = problem;
  else {
    const note = doc.createElement("div");
    note.className = "molat-math-note";
    note.textContent = problem;
    host.append(note);
  }
}

const texOf = (attrs: Readonly<Record<string, unknown>> | undefined): string => (typeof attrs?.tex === "string" ? attrs.tex : "");

/** Draws without waiting. A reader that doesn't load leaves the TeX showing. */
const drawNow = (host: HTMLElement, tex: string, isBlock: boolean): void => void drawMath(host, tex, isBlock).catch(() => {});

export const renderMathBlock: BlockRenderer = (block, doc) => {
  const dom = doc.createElement("div");
  dom.className = "molat-math-block";
  dom.contentEditable = "false";
  // What is drawn is only a view of the TeX: a copy pasted back is read from these.
  dom.dataset.type = MATH_BLOCK;
  dom.dataset.rendition = "";
  const show = (tex: string): void => {
    dom.dataset.attrs = JSON.stringify({ tex });
    drawNow(dom, tex, true);
  };
  show(texOf(block.attrs));
  return {
    dom,
    update: (next) => {
      show(texOf(next.attrs));
      return true;
    },
  };
};

export const renderInlineMath: AtomRenderer = (atom, doc) => {
  const span = doc.createElement("span");
  span.className = "molat-math";
  drawNow(span, texOf(atom.attrs), false);
  return span;
};

const drawnMath = `[data-atom="${INLINE_MATH}"], [data-type="${MATH_BLOCK}"]`;

/** Whether a range covers a formula, whose text is not what it says. */
export function coversMath(range: Range, root: HTMLElement): boolean {
  return [...root.querySelectorAll(drawnMath)].some((math) => range.intersectsNode(math));
}

/** A copy of `content` with each formula as its TeX between dollar signs, for plain text. */
export function withMathAsTex(content: HTMLElement): HTMLElement {
  const copy = content.cloneNode(true) as HTMLElement;
  for (const math of copy.querySelectorAll<HTMLElement>(drawnMath)) {
    const dollars = math.dataset.atom ? "$" : "$$";
    let tex = "";
    try {
      tex = texOf(JSON.parse(math.dataset.attrs ?? "{}") as Record<string, unknown>);
    } catch {
      // Attrs an app wrote badly: the formula is left out.
    }
    math.textContent = tex && `${dollars}${tex}${dollars}`;
  }
  return copy;
}
