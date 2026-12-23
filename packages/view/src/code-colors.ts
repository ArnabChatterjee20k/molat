// Colors code with CSS highlights: no element is added or changed, so the caret, input methods and copying never
// notice, and nothing about the colors is stored. Only code near the viewport is colored, and in a long block only the
// part of it that is near.
import type { BlockId } from "@molat/engine";
import { codeLanguageOf, type CodeLanguageId } from "./code-language.ts";
import type { CodeToken } from "./code-tokens.ts";
import type { BlockTree } from "./render.ts";
import { textNodesIn } from "./selection.ts";

type Tokenizer = typeof import("./code-tokens.ts");
type BrowserWindow = Window & typeof globalThis;

/** Code past this many characters keeps the text's color. */
export const MAX_COLORED_LENGTH = 100_000;
/** A block longer than this has colors only near the viewport, because each one costs time whenever the block is drawn. */
const WHOLE_BLOCK_LENGTH = 8_000;
/** How far outside the viewport code is colored, in viewport heights. */
const MARGIN = 1;
/** Text with a color of its own that says more than the code's: suggested insertions and removals. */
const OWN_COLOR = '[data-mark="insertion"], [data-mark="deletion"], [data-suggested-change="remove"]';
/** Below highlights of found text, which have the default priority of 0. */
const PRIORITY = -1;

interface CodeBlock {
  dom: HTMLElement;
  isNear: boolean;
  marks: readonly { readonly highlight: Highlight; readonly range: StaticRange }[];
  /** The tokens of the code as last colored. */
  colored: { readonly code: string; readonly language: CodeLanguageId; readonly tokens: readonly CodeToken[] } | null;
  /** The characters that have colors, in a block too long to have them all. */
  shown: { readonly from: number; readonly to: number } | null;
}

/** One view's colors. The page has one highlight per kind of token, which every view on it adds its own ranges to. */
export class CodeColors {
  readonly #window: BrowserWindow | null;
  readonly #tree: BlockTree;
  readonly #blocks = new Map<BlockId, CodeBlock>();
  #observer: IntersectionObserver | null = null;
  #tokenizer: Tokenizer | null = null;
  #isLoading = false;
  #isDestroyed = false;
  /** Listens for scrolling while a long block is near. */
  #scrolling: AbortController | null = null;
  #frame = 0;

  constructor(window: Window | null, tree: BlockTree) {
    this.#tree = tree;
    const browser = window as BrowserWindow | null;
    this.#window = typeof browser?.Highlight === "function" && typeof browser.StaticRange === "function" && browser.CSS?.highlights ? browser : null;
  }

  /** Colors the code among blocks just drawn, whose old text nodes are gone, and forgets blocks that left. */
  refresh(drawn: readonly BlockId[]): void {
    if (!this.#window) return;
    for (const [id, block] of this.#blocks) if (!this.#isCode(id)) this.#forget(id, block);
    let isLongDrawn = false;
    for (const id of drawn) {
      if (!this.#isCode(id)) continue;
      const { dom } = this.#tree.get(id)!;
      let block = this.#blocks.get(id);
      if (block?.dom !== dom) {
        if (block) this.#observer?.unobserve(block.dom);
        // Drawn anew in the same place: as near as it was, until the observer says otherwise.
        block = Object.assign(block ?? { isNear: false, marks: [], colored: null, shown: null }, { dom });
        this.#blocks.set(id, block);
        this.#watch(id, block);
      }
      if (block.isNear) this.#color(id, block);
      isLongDrawn ||= block.shown !== null;
    }
    this.#watchScrolling();
    // What was drawn can have moved text into or out of the colored part.
    if (isLongDrawn) this.#followSoon();
  }

  destroy(): void {
    this.#isDestroyed = true;
    for (const [id, block] of this.#blocks) this.#forget(id, block);
    this.#observer?.disconnect();
    this.#watchScrolling();
  }

  #isCode(id: BlockId): boolean {
    const entry = this.#tree.get(id);
    return entry?.kind === "text" && entry.block.type === "code_block";
  }

  #watch(id: BlockId, block: CodeBlock): void {
    const Observer = this.#window!.IntersectionObserver;
    if (typeof Observer !== "function") {
      block.isNear = true;
      return;
    }
    this.#observer ??= new Observer(
      (entries) => {
        if (this.#isDestroyed) return;
        for (const { target, isIntersecting } of entries) {
          const nearId = target.getAttribute("data-block-id");
          const near = nearId === null ? undefined : this.#blocks.get(nearId);
          if (near?.dom !== target || near.isNear === isIntersecting) continue;
          near.isNear = isIntersecting;
          if (isIntersecting) this.#color(nearId!, near);
          else {
            this.#erase(near);
            // It can come back at another place in it.
            near.shown = null;
          }
        }
        this.#watchScrolling();
      },
      { rootMargin: `${MARGIN * 100}% 0px` },
    );
    this.#observer.observe(block.dom);
  }

  #forget(id: BlockId, block: CodeBlock): void {
    this.#erase(block);
    this.#observer?.unobserve(block.dom);
    this.#blocks.delete(id);
  }

  #erase(block: CodeBlock): void {
    for (const { highlight, range } of block.marks) highlight.delete(range);
    block.marks = [];
  }

  #color(id: BlockId, block: CodeBlock): void {
    this.#erase(block);
    const entry = this.#tree.get(id)!;
    const language = codeLanguageOf(entry.block.attrs?.language)?.id;
    if (!language || language === "text") {
      block.colored = null;
      return;
    }
    if (!this.#tokenizer) return this.#load();
    // From the elements, not the document: they also show what an input method is composing.
    const nodes = textNodesIn(entry.contentDOM);
    let code = "";
    for (const { node } of nodes) if (code.length < MAX_COLORED_LENGTH) code += node.data;
    if (code.length > MAX_COLORED_LENGTH) code = code.slice(0, MAX_COLORED_LENGTH);
    if (block.colored?.code !== code || block.colored.language !== language) block.colored = { code, language, tokens: this.#tokenizer.codeTokens(code, language) };
    const { tokens } = block.colored;
    if (code.length <= WHOLE_BLOCK_LENGTH) block.shown = null;
    else block.shown ??= this.#charactersNear(nodes);
    const { from, to } = block.shown ?? { from: 0, to: code.length };

    const marks: { highlight: Highlight; range: StaticRange }[] = [];
    let next = firstEndingAfter(tokens, from);
    for (const { node, from: nodeFrom, to: nodeTo } of nodes) {
      if (nodeTo <= from || node.parentElement?.closest(OWN_COLOR)) continue;
      while (next < tokens.length && tokens[next]!.to <= nodeFrom) next++;
      // A token can go on in the next node, so `next` stays on the last one here.
      for (; next < tokens.length && tokens[next]!.from < Math.min(nodeTo, to); next++) {
        const token = tokens[next]!;
        const range = new this.#window!.StaticRange({
          startContainer: node,
          startOffset: Math.max(token.from, nodeFrom) - nodeFrom,
          endContainer: node,
          endOffset: Math.min(token.to, nodeTo) - nodeFrom,
        });
        const highlight = this.#highlight(token.kind);
        highlight.add(range);
        marks.push({ highlight, range });
        if (token.to > nodeTo) break;
      }
      if (nodeTo >= to) break;
    }
    block.marks = marks;
  }

  #highlight(kind: string): Highlight {
    const { CSS, Highlight } = this.#window!;
    const name = `molat-code-${kind}`;
    let highlight = CSS.highlights.get(name);
    if (!highlight) {
      highlight = new Highlight();
      highlight.priority = PRIORITY;
      CSS.highlights.set(name, highlight);
    }
    return highlight;
  }

  /** Loads what splits code into tokens, the first time code in a known language comes near, then colors what is near. */
  #load(): void {
    if (this.#isLoading) return;
    this.#isLoading = true;
    import("./code-tokens.ts").then(
      (tokenizer) => {
        this.#tokenizer = tokenizer;
        if (this.#isDestroyed) return;
        for (const [id, block] of this.#blocks) if (block.isNear && this.#isCode(id)) this.#color(id, block);
        this.#watchScrolling();
      },
      // Offline, or a page older than the server's files: the code stays plain, and is tried again when next drawn.
      () => {
        this.#isLoading = false;
      },
    );
  }

  // ---- Long blocks ------------------------------------------------------------------------

  #watchScrolling(): void {
    const isNeeded = !this.#isDestroyed && [...this.#blocks.values()].some((block) => block.isNear && block.shown);
    if (isNeeded === !!this.#scrolling) return;
    if (!isNeeded) {
      this.#scrolling!.abort();
      this.#scrolling = null;
      if (this.#frame) this.#window!.cancelAnimationFrame(this.#frame);
      this.#frame = 0;
      return;
    }
    this.#scrolling = new AbortController();
    const onMove = () => this.#followSoon();
    // Scroll events of boxes inside the page don't bubble, so they are caught on the way down.
    this.#window!.addEventListener("scroll", onMove, { capture: true, passive: true, signal: this.#scrolling.signal });
    this.#window!.addEventListener("resize", onMove, { signal: this.#scrolling.signal });
  }

  #followSoon(): void {
    this.#frame ||= this.#window!.requestAnimationFrame(() => {
      this.#frame = 0;
      this.#followViewport();
    });
  }

  /** Colors the part of each long block that has come near the viewport. */
  #followViewport(): void {
    for (const [id, block] of this.#blocks) {
      if (!block.isNear || !block.shown || !this.#isCode(id)) continue;
      const nodes = textNodesIn(this.#tree.get(id)!.contentDOM);
      const seen = this.#charactersNear(nodes, 0);
      if (seen.from >= block.shown.from && seen.to <= block.shown.to) continue;
      block.shown = this.#charactersNear(nodes);
      this.#color(id, block);
    }
  }

  /** The characters between `margin` viewport heights above the viewport and as many below it. */
  #charactersNear(nodes: ReturnType<typeof textNodesIn>, margin = MARGIN): { readonly from: number; readonly to: number } {
    const height = this.#window!.innerHeight;
    const length = Math.min(nodes.at(-1)?.to ?? 0, MAX_COLORED_LENGTH);
    const range = this.#window!.document.createRange();
    const topOf = (at: number): number => {
      const { node, from } = nodes[firstEndingAfter(nodes, at)]!;
      range.setStart(node, at - from);
      range.setEnd(node, at - from + 1);
      return range.getBoundingClientRect().top;
    };
    /** The first character at or below `y`. */
    const firstBelow = (y: number): number => {
      let low = 0;
      let high = length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (topOf(middle) < y) low = middle + 1;
        else high = middle;
      }
      return low;
    };
    return { from: firstBelow(-margin * height), to: firstBelow((1 + margin) * height) };
  }
}

/** The index of the first of these parts, in order, that ends after `at`. */
function firstEndingAfter(parts: readonly { readonly to: number }[], at: number): number {
  let low = 0;
  let high = parts.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (parts[middle]!.to <= at) low = middle + 1;
    else high = middle;
  }
  return low;
}
