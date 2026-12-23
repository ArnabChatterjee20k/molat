// Formulas: TeX drawn as MathML. What reads the TeX is loaded when the first formula comes near what is on screen. Until
// then a formula is a blank about its size, so nothing flashes or jumps; TeX that can't be read shows as it is.
import type { MathNode } from "@molat/engine/math";
import type { AtomRenderer, BlockRenderer } from "./render.ts";

/** The type of a formula on a line of its own. */
export const MATH_BLOCK = "math_block";
/** The type of a formula in a line of text. */
export const INLINE_MATH = "math";

type MathReader = typeof import("@molat/engine/math");

let reader: MathReader | null = null;
let loading: Promise<MathReader> | null = null;

/** How long a formula stays blank while what draws it loads. After that its TeX shows. */
const slowAfterMs = 2_000;

/** Loads what draws formulas, and draws those that wait for it. When that fails they show their TeX, and the next formula drawn tries again. */
export function loadMath(): Promise<MathReader> {
  if (loading) return loading;
  const slow = setTimeout(() => {
    for (const ref of blanks) ref.deref()?.querySelector(BLANK)?.classList.add("molat-math-slow");
  }, slowAfterMs);
  loading = import("@molat/engine/math").then(
    (loaded) => {
      clearTimeout(slow);
      reader = loaded;
      fillBlanks((host, tex, isBlock) => draw(host, tex, isBlock, loaded));
      return loaded;
    },
    (error: unknown) => {
      clearTimeout(slow);
      loading = null;
      fillBlanks((host, tex, isBlock) => showSource(host, tex, null, isBlock));
      throw error;
    },
  );
  return loading;
}

/** Which TeX an element is to show, so an older drawing that waited for the reader is dropped. */
const latest = new WeakMap<HTMLElement, { readonly tex: string; readonly isBlock: boolean }>();

/** Draws `tex` in `host`, now or as soon as formulas can be drawn. Resolves to why it can't be drawn, or null. */
export async function drawMath(host: HTMLElement, tex: string, isBlock: boolean): Promise<string | null> {
  const wanted = { tex, isBlock };
  latest.set(host, wanted);
  const math = reader ?? (await loadMath());
  return latest.get(host) === wanted ? draw(host, tex, isBlock, math) : null;
}

/** The elements that show a blank, for when the reader is there. Weak: one that has left the page is forgotten. */
let blanks: WeakRef<HTMLElement>[] = [];

/** Draws at once when the reader is there. Otherwise leaves a blank, and loads the reader when it comes near. */
function drawWhenNear(host: HTMLElement, tex: string, isBlock: boolean): void {
  if (reader) return void drawMath(host, tex, isBlock);
  latest.set(host, { tex, isBlock });
  showBlank(host, tex, isBlock);
  blanks.push(new WeakRef(host));
  const observer = nearObserver(host.ownerDocument.defaultView);
  if (observer) observer.observe(host);
  else loadMath().catch(() => {});
}

const observers = new WeakMap<Window, IntersectionObserver>();

/** Tells when a formula is less than a screen away. None where nothing is on screen, as in a document built for a copy. */
function nearObserver(page: (Window & typeof globalThis) | null): IntersectionObserver | null {
  if (typeof page?.IntersectionObserver !== "function") return null;
  let observer = observers.get(page);
  if (!observer) {
    observer = new page.IntersectionObserver((entries, self) => {
      if (reader) self.disconnect();
      else if (entries.some((entry) => entry.isIntersecting)) loadMath().catch(() => {});
    }, { rootMargin: "100% 0px" });
    observers.set(page, observer);
  }
  return observer;
}

function fillBlanks(show: (host: HTMLElement, tex: string, isBlock: boolean) => unknown): void {
  const waiting = blanks;
  blanks = [];
  for (const ref of waiting) {
    const host = ref.deref();
    const wanted = host?.querySelector(BLANK) && latest.get(host);
    if (host && wanted) show(host, wanted.tex, wanted.isBlock);
  }
}

const BLANK = ".molat-math-blank";

/**
 * A blank of about the formula's size, which holds its TeX for screen readers and find in page. Its TeX shows in print, and
 * when loading takes long.
 */
function showBlank(host: HTMLElement, tex: string, isBlock: boolean): void {
  const blank = host.ownerDocument.createElement("code");
  blank.className = "molat-math-source molat-math-blank";
  blank.textContent = tex;
  const { width, height } = roughSize(tex);
  if (isBlock) blank.style.height = `${height.toFixed(2)}em`;
  else blank.style.width = `${width.toFixed(2)}em`;
  host.replaceChildren(blank);
}

const large = [
  { command: /\\(?:frac|dfrac|binom)/, height: 1.8 },
  { command: /\\(?:sum|prod)/, height: 1.85 },
  { command: /\\i{0,2}int|\\oint/, height: 1.65 },
  { command: /\\lim/, height: 1.5 },
];

/** About how large a formula is drawn, in ems of the text around it: measured on common ones, and only read from the start of a long one. */
function roughSize(tex: string): { width: number; height: number } {
  const start = tex.slice(0, 1_000);
  const rows = start.split("\\\\");
  const heights = rows.map((row) => Math.max(rows.length > 1 ? 1.25 : 1.1, ...large.filter(({ command }) => command.test(row)).map(({ height }) => height)));
  const line = start
    .replace(/\\(?:begin|end)\{[a-z]*\}/g, "")
    .replace(/\\d?frac\{([^{}]*)\}\{([^{}]*)\}/g, (_, over: string, under: string) => (over.length > under.length ? over : under))
    .replace(/\\(?:left|right|sqrt|text|mathbf|mathrm|[,;:!])/g, "")
    .replace(/\\(?:le|ge|leq|geq|pm|to|times|cdot|approx|in)(?![a-z])/gi, "=")
    .replace(/\\[a-z]+/gi, "x");
  let scripts = 0;
  const base = line.replace(/[_^](?:\{([^{}]*)\}|([^{}\s]))/g, (_, group: string | undefined, one: string | undefined) => {
    scripts += (group ?? one ?? "").length;
    return "";
  });
  const operators = base.match(/[=+\-<>]/g)?.length ?? 0;
  const width = base.replace(/[{}&\s]/g, "").length * 0.6 + operators * 0.6 + scripts * 0.36;
  return { width: Math.min(30, Math.max(0.6, width)), height: heights.reduce((sum, height) => sum + height, 0) };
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

export const renderMathBlock: BlockRenderer = (block, doc) => {
  const dom = doc.createElement("div");
  dom.className = "molat-math-block";
  dom.contentEditable = "false";
  // What is drawn is only a view of the TeX: a copy pasted back is read from these.
  dom.dataset.type = MATH_BLOCK;
  dom.dataset.rendition = "";
  const show = (tex: string): void => {
    dom.dataset.attrs = JSON.stringify({ tex });
    drawWhenNear(dom, tex, true);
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
  drawWhenNear(span, texOf(atom.attrs), false);
  return span;
};

const drawnMath = `[data-atom="${INLINE_MATH}"], [data-type="${MATH_BLOCK}"]`;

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
