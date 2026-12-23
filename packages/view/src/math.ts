// Formulas: TeX drawn as MathML. What reads the TeX is loaded when the first formula comes near what is on screen. Until
// then a formula is a blank about its size, so nothing flashes or jumps; TeX that can't be read shows as it is.
import type { AtomRenderer, BlockRenderer } from "./render.ts";

/** The type of a formula on a line of its own. */
export const MATH_BLOCK = "math_block";
/** The type of a formula in a line of text. */
export const INLINE_MATH = "math";

type MathDrawing = typeof import("./math-drawing.ts");

let drawing: MathDrawing | null = null;
let loading: Promise<MathDrawing> | null = null;

/** Whether loading failed, or took so long that formulas show their TeX: one drawn after that shows it at once. */
let isTexShown = false;

/** How long a formula stays blank while what draws it loads. After that its TeX shows. */
const slowAfterMs = 2_000;

/** Loads what draws formulas, and draws those that wait for it. When that fails they show their TeX, and the next formula to come near tries again. */
function loadMath(): Promise<MathDrawing> {
  if (loading) return loading;
  const slow = setTimeout(showTexOfBlanks, slowAfterMs);
  loading = import("./math-drawing.ts").finally(() => clearTimeout(slow)).then(
    (loaded) => {
      drawing = loaded;
      for (const host of waiting()) {
        const { tex, isBlock } = latest.get(host)!;
        drawing.drawIn(host, tex, isBlock);
      }
      blanks = [];
      return loaded;
    },
    (error: unknown) => {
      loading = null;
      showTexOfBlanks();
      throw error;
    },
  );
  return loading;
}

function showTexOfBlanks(): void {
  isTexShown = true;
  for (const host of waiting()) host.querySelector(BLANK)!.classList.add("molat-math-slow");
}

/** Which TeX an element is to show, so an older drawing that waited is dropped. */
const latest = new WeakMap<HTMLElement, { readonly tex: string; readonly isBlock: boolean }>();

/** Draws `tex` in `host`, now or as soon as formulas can be drawn. Resolves to why it can't be drawn, or null. */
export async function drawMath(host: HTMLElement, tex: string, isBlock: boolean): Promise<string | null> {
  const wanted = { tex, isBlock };
  latest.set(host, wanted);
  const math = drawing ?? (await loadMath());
  return latest.get(host) === wanted ? math.drawIn(host, tex, isBlock) : null;
}

/** The elements that show a blank, for when they can be drawn. Weak: one that has left the page is forgotten. */
let blanks: WeakRef<HTMLElement>[] = [];

/** Draws at once when that can be done. Otherwise leaves a blank, and loads what draws it when it comes near. */
function drawWhenNear(host: HTMLElement, tex: string, isBlock: boolean): void {
  if (drawing) return void drawMath(host, tex, isBlock);
  latest.set(host, { tex, isBlock });
  showBlank(host, tex, isBlock);
  blanks.push(new WeakRef(host));
  if (host.ownerDocument.defaultView === window && typeof IntersectionObserver === "function") {
    observer ??= new IntersectionObserver((entries, self) => {
      if (drawing) self.disconnect();
      else if (entries.some((entry) => entry.isIntersecting)) loadMath().catch(() => {});
    }, { rootMargin: "100% 0px" });
    observer.observe(host);
  } else loadMath().catch(() => {});
}

/** Tells when a formula of this page is less than a screen away. Those in another window or in a copy being built aren't watched. */
let observer: IntersectionObserver | undefined;

/** The elements that still show a blank. */
const waiting = (): HTMLElement[] => blanks.map((ref) => ref.deref()).filter((host) => host?.querySelector(BLANK)) as HTMLElement[];

const BLANK = ".molat-math-blank";

/**
 * A blank of about the formula's size, which holds its TeX for screen readers and find in page. Its TeX shows in print, and
 * when loading takes long.
 */
function showBlank(host: HTMLElement, tex: string, isBlock: boolean): void {
  const blank = host.ownerDocument.createElement("code");
  blank.className = "molat-math-source molat-math-blank";
  blank.classList.toggle("molat-math-slow", isTexShown);
  blank.textContent = tex;
  const { width, height } = roughSize(tex);
  if (isBlock) blank.style.height = `${height.toFixed(2)}em`;
  else blank.style.width = `${width.toFixed(2)}em`;
  host.replaceChildren(blank);
}

/** Commands that make a line of a formula taller, with its height in ems. The first one it has counts. */
const tall: readonly (readonly [RegExp, number])[] = [
  [/\\(?:sum|prod|d?frac|binom)/, 1.8],
  [/\\(?:i*|o)int/, 1.65],
  [/\\lim/, 1.5],
  [/^/, 1.2],
];

/** About how large a formula is drawn, in ems of the text around it: measured on common ones, and only read from the start of a long one. */
function roughSize(tex: string): { width: number; height: number } {
  const start = tex.slice(0, 1_000);
  const height = start.split("\\\\").reduce((sum, row) => sum + tall.find(([command]) => command.test(row))![1], 0);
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
  return { width: Math.min(30, Math.max(0.6, width)), height };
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
