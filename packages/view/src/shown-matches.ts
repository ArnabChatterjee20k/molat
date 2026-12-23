// Search matches drawn over the text with the CSS Custom Highlight API: no element is added or changed,
// so the selection, input methods and other people's copies never notice.
import type { Block, BlockId, TextRange } from "@molat/engine";
import type { BlockTree, RenderedBlock } from "./render.ts";
import { forEachLeaf, TEXT_NODE } from "./selection.ts";

/** What to highlight: the matches of each block, asked for as it is drawn, and the one the person is at. */
export interface ShownMatches {
  /** The matches in a block, in order and without overlap. The same list for the same block. */
  matchesIn(block: Block): readonly TextRange[];
  readonly current: TextRange | null;
}

type BrowserWindow = Window & typeof globalThis;

/** Most matches highlighted in one block, which an edit in it draws again. The current match is always highlighted. */
const MAX_DRAWN_IN_BLOCK = 1_000;

const MATCH = "molat-match";
const CURRENT_MATCH = "molat-current-match";

/** One view's highlights. The page has one list per name, which every view on it adds its own ranges to. */
export class MatchHighlights {
  readonly #tree: BlockTree;
  readonly #window: BrowserWindow | null;
  #shown: ShownMatches | null = null;
  /** What is highlighted in each block, and the matches it was drawn from. */
  readonly #drawn = new Map<BlockId, { readonly matches: readonly TextRange[]; readonly contentDOM: HTMLElement; readonly ranges: readonly StaticRange[] }>();
  #current: StaticRange | null = null;
  /** The block showing text an input method composes, which isn't in the document yet: nothing is highlighted there. */
  #composingIn: BlockId | undefined;

  constructor(tree: BlockTree, window: Window | null) {
    this.#tree = tree;
    const browser = window as BrowserWindow | null;
    this.#window = typeof browser?.Highlight === "function" && typeof browser.StaticRange === "function" && browser.CSS?.highlights ? browser : null;
  }

  show(shown: ShownMatches | null): void {
    this.#shown = shown;
    if (!this.#window) return;
    if (!shown) {
      for (const id of [...this.#drawn.keys()]) this.#erase(id);
      this.#drawCurrent();
      return;
    }
    for (const id of [...this.#drawn.keys()]) if (!this.#tree.get(id)) this.#erase(id);
    for (const entry of this.#tree.drawn) this.#draw(entry);
    this.#drawCurrent();
  }

  /** Highlights blocks that were just drawn again: their old text nodes are gone. */
  redraw(ids: readonly BlockId[], composingIn: BlockId | undefined): void {
    this.#composingIn = composingIn;
    if (!this.#shown || !this.#window) return;
    for (const id of ids) {
      this.#erase(id);
      const entry = this.#tree.get(id);
      if (entry) this.#draw(entry);
    }
    if (this.#shown.current && ids.includes(this.#shown.current.blockId)) this.#drawCurrent();
  }

  #draw(entry: RenderedBlock): void {
    if (entry.kind !== "text" || entry.block.id === this.#composingIn) return;
    const { block, contentDOM } = entry;
    const matches = this.#shown!.matchesIn(block);
    const known = this.#drawn.get(block.id);
    if (known?.matches === matches && known.contentDOM === contentDOM) return;
    if (known) this.#erase(block.id);
    if (matches.length === 0) return;
    const ranges = this.#rangesOf(contentDOM, matches.slice(0, MAX_DRAWN_IN_BLOCK));
    this.#drawn.set(block.id, { matches, contentDOM, ranges });
    const highlight = this.#highlight(MATCH);
    for (const range of ranges) highlight.add(range);
  }

  #erase(id: BlockId): void {
    const known = this.#drawn.get(id);
    if (!known) return;
    this.#drawn.delete(id);
    this.#remove(MATCH, known.ranges);
  }

  #drawCurrent(): void {
    if (this.#current) this.#remove(CURRENT_MATCH, [this.#current]);
    this.#current = null;
    const match = this.#shown?.current;
    const entry = match && this.#tree.get(match.blockId);
    if (!match || entry?.kind !== "text" || match.blockId === this.#composingIn) return;
    // An edit can have moved it on since: then it waits for the search to say where it is now.
    const isStillThere = this.#shown!.matchesIn(entry.block).some(({ from, to }) => from === match.from && to === match.to);
    this.#current = isStillThere ? (this.#rangesOf(entry.contentDOM, [match])[0] ?? null) : null;
    if (this.#current) this.#highlight(CURRENT_MATCH).add(this.#current);
  }

  #highlight(name: string): Highlight {
    const { CSS, Highlight } = this.#window!;
    let highlight = CSS.highlights.get(name);
    if (!highlight) {
      highlight = new Highlight();
      highlight.priority = name === CURRENT_MATCH ? 1 : 0;
      CSS.highlights.set(name, highlight);
    }
    return highlight;
  }

  #remove(name: string, ranges: readonly StaticRange[]): void {
    const { highlights } = this.#window!.CSS;
    const highlight = highlights.get(name);
    if (!highlight) return;
    for (const range of ranges) highlight.delete(range);
    if (highlight.size === 0) highlights.delete(name);
  }

  /** Where each match is in the DOM, in one walk over the block. */
  #rangesOf(contentDOM: HTMLElement, matches: readonly TextRange[]): StaticRange[] {
    const ranges: StaticRange[] = [];
    let next = 0;
    let start: { readonly node: Node; readonly offset: number } | null = null;
    let pos = 0;
    forEachLeaf(contentDOM, (leaf, size) => {
      const end = pos + size;
      while (leaf.nodeType === TEXT_NODE && next < matches.length) {
        const match = matches[next]!;
        if (!start && match.from < end) start = { node: leaf, offset: match.from - pos };
        if (!start || match.to > end) break;
        ranges.push(new this.#window!.StaticRange({ startContainer: start.node, startOffset: start.offset, endContainer: leaf, endOffset: match.to - pos }));
        start = null;
        next++;
      }
      pos = end;
      return next === matches.length;
    });
    return ranges;
  }
}

/** Space kept between text scrolled to and the edges of what it scrolls in, for bars that stick there. */
const EDGE_SPACE = 96;

function scrolls(element: Element, axis: "x" | "y"): boolean {
  const { overflowX, overflowY } = element.ownerDocument.defaultView!.getComputedStyle(element);
  const isLonger = axis === "x" ? element.scrollWidth > element.clientWidth : element.scrollHeight > element.clientHeight;
  return isLonger && /auto|scroll|overlay/.test(axis === "x" ? overflowX : overflowY);
}

/** Scrolls everything around `inside` that scrolls until `target` is in the middle of it, unless it is well inside already. */
export function bringIntoView(target: Range | Element, inside: Element): void {
  const page = inside.ownerDocument.scrollingElement ?? inside.ownerDocument.documentElement;
  const window = inside.ownerDocument.defaultView!;
  for (let box: Element | null = inside; box; box = box === page ? null : (box.parentElement ?? (box.getRootNode() as Partial<ShadowRoot>).host ?? page)) {
    const isPage = box === page;
    const edges = isPage ? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight } : box.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    const space = Math.min(EDGE_SPACE, (edges.bottom - edges.top) / 4);
    const isInHeight = rect.top >= edges.top + space && rect.bottom <= edges.bottom - space;
    const isInWidth = rect.left >= edges.left && rect.right <= edges.right;
    const top = !isInHeight && (isPage || scrolls(box, "y")) ? (rect.top + rect.bottom - edges.top - edges.bottom) / 2 : 0;
    const left = !isInWidth && (isPage || scrolls(box, "x")) ? (rect.left + rect.right - edges.left - edges.right) / 2 : 0;
    if (top !== 0 || left !== 0) box.scrollBy({ top, left, behavior: "instant" });
  }
}
