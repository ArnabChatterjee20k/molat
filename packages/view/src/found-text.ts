import type { Block, BlockId, Inline, TextRange } from "@molat/engine";
import type { BlockTree } from "./render.ts";
import { textNodesIn } from "./selection.ts";

/** The names of the CSS highlights (`::highlight(…)` in style.ts) of the found text, and of the match stepped to. */
const FOUND = "molat-found";
const FOUND_CURRENT = "molat-found-current";

/** The most matches marked in one block besides the current one: the browser paints all of a block's marks again on each edit in it. */
const MAX_MARKS_IN_BLOCK = 1000;

/** The matches in one text block, in order, and the content they were found in: other content has them elsewhere. */
interface BlockMatches {
  ranges: readonly TextRange[];
  content: readonly Inline[] | undefined;
  marks: readonly StaticRange[];
}

/** Finds the matches in one text block. */
export type FindInBlock = (block: Block) => readonly TextRange[];

/**
 * Marks found text with CSS highlights, which leave the DOM as it is: selection, input and copy don't see
 * them. Only drawn blocks have marks; one drawn or changed later gets its own from `refresh`.
 */
export class FoundText {
  readonly #document: Document;
  readonly #tree: BlockTree;
  #byBlock = new Map<BlockId, BlockMatches>();
  #current: TextRange | undefined;
  #currentMark: StaticRange | undefined;
  #findInBlock: FindInBlock | undefined;

  constructor(document: Document, tree: BlockTree) {
    this.#document = document;
    this.#tree = tree;
  }

  /** Marks `matches` in place of those marked now, and `current`, one of them, in its own colour. `findInBlock` finds them again in a block that changes. */
  show(matches: readonly TextRange[], current: TextRange | undefined, contentOf: (id: BlockId) => readonly Inline[] | undefined, findInBlock?: FindInBlock): void {
    for (const block of this.#byBlock.values()) this.#unmark(block);
    this.#setCurrentMark(undefined);
    this.#byBlock = new Map();
    this.#current = current;
    this.#findInBlock = findInBlock;
    let ranges: TextRange[] = [];
    for (const range of matches) {
      if (ranges[0]?.blockId !== range.blockId) this.#byBlock.set(range.blockId, { ranges: (ranges = []), content: contentOf(range.blockId), marks: [] });
      ranges.push(range);
    }
    for (const id of this.#byBlock.keys()) this.#mark(id);
  }

  /** Marks the matches in blocks just drawn again. `composing` is a block showing text the document doesn't have yet: it gets none. */
  refresh(drawn: readonly BlockId[], composing?: BlockId): void {
    if (this.#byBlock.size === 0 && !this.#findInBlock) return;
    for (const id of drawn) this.#mark(id, id === composing);
  }

  #mark(id: BlockId, isComposing = false): void {
    let block = this.#byBlock.get(id);
    if (block) this.#unmark(block);
    if (this.#current?.blockId === id) this.#setCurrentMark(undefined);
    const entry = this.#tree.get(id);
    if (!entry || entry.kind !== "text" || isComposing) return;
    const { content } = entry.block;
    if (this.#findInBlock && block?.content !== content) this.#byBlock.set(id, (block = { ranges: this.#findInBlock(entry.block), content, marks: [] }));
    if (!block || block.ranges.length === 0 || block.content !== content) return;
    const highlight = this.#highlight(FOUND);
    if (!highlight) return;
    const nodes = textNodesIn(entry.contentDOM);
    const marks: StaticRange[] = [];
    let first = 0;
    for (const range of block.ranges) {
      const isCurrent = range.from === this.#current?.from && range.to === this.#current.to && id === this.#current.blockId;
      if (!isCurrent && marks.length === MAX_MARKS_IN_BLOCK) continue;
      while (first < nodes.length && nodes[first]!.to <= range.from) first++;
      let last = first;
      while (last < nodes.length && nodes[last]!.to < range.to) last++;
      const start = nodes[first];
      const end = nodes[last];
      if (!start || !end) break;
      const mark = new StaticRange({ startContainer: start.node, startOffset: range.from - start.from, endContainer: end.node, endOffset: range.to - end.from });
      if (isCurrent) this.#setCurrentMark(mark);
      else marks.push(mark);
    }
    block.marks = marks;
    for (const mark of marks) highlight.add(mark);
  }

  #unmark(block: BlockMatches): void {
    const highlight = block.marks.length > 0 ? this.#highlight(FOUND) : undefined;
    for (const mark of block.marks) highlight?.delete(mark);
    block.marks = [];
  }

  #setCurrentMark(mark: StaticRange | undefined): void {
    if (this.#currentMark) this.#highlight(FOUND_CURRENT)?.delete(this.#currentMark);
    this.#currentMark = mark;
    if (mark) this.#highlight(FOUND_CURRENT)?.add(mark);
  }

  /** The document's highlight of this name, shared by every editor in it. Undefined where the browser has none. */
  #highlight(name: string): Highlight | undefined {
    const view = this.#document.defaultView as (Window & typeof globalThis) | null;
    const registry = view?.CSS?.highlights;
    if (!registry || typeof view?.Highlight !== "function") return undefined;
    let highlight = registry.get(name);
    if (!highlight) registry.set(name, (highlight = new view.Highlight()));
    return highlight;
  }
}

/** How much of a scrolling box, from its top and bottom edge, counts as out of sight: a bar or toolbar may cover it. */
const EDGE = 0.15;

/** Scrolls every scrolling box around `range`, and the window, so that it shows, about in the middle. One already in sight, and not under `cover`, isn't moved. */
export function scrollToRange(range: Range, cover?: Element): void {
  const doc = range.startContainer.ownerDocument!;
  const view = doc.defaultView;
  if (!view) return;
  const page = doc.scrollingElement;
  const start = range.startContainer;
  for (let node: Node | null = start.nodeType === 1 ? start : start.parentNode; node; node = node.parentNode ?? (node as ShadowRoot).host ?? null) {
    if (node.nodeType !== 1 || node === page || node === doc.body) continue;
    const box = node as Element;
    const canScrollDown = box.scrollHeight > box.clientHeight;
    const canScrollAcross = box.scrollWidth > box.clientWidth;
    if (!canScrollDown && !canScrollAcross) continue;
    const { overflowX, overflowY } = view.getComputedStyle(box);
    const edge = box.getBoundingClientRect();
    const target = range.getBoundingClientRect();
    if (canScrollDown && scrolls(overflowY)) box.scrollTop += distanceToShow(target.top, target.bottom, edge.top + box.clientTop, box.clientHeight, isUnder(cover, target));
    if (canScrollAcross && scrolls(overflowX)) box.scrollLeft += distanceToShow(target.left, target.right, edge.left + box.clientLeft, box.clientWidth);
  }
  const target = range.getBoundingClientRect();
  view.scrollBy({ top: distanceToShow(target.top, target.bottom, 0, view.innerHeight, isUnder(cover, target)), left: target.left < 0 || target.right > view.innerWidth ? distanceToShow(target.left, target.right, 0, view.innerWidth) : 0, behavior: "instant" });
}

function scrolls(overflow: string): boolean {
  return overflow === "auto" || overflow === "scroll";
}

function isUnder(cover: Element | undefined, target: DOMRect): boolean {
  const box = cover?.getBoundingClientRect();
  return !!box && target.top < box.bottom && target.bottom > box.top && target.left < box.right && target.right > box.left;
}

/** How far to scroll a box from `edge`, `size` long, to bring `from..to` to its middle; 0 when it is in sight, unless it is covered there. */
function distanceToShow(from: number, to: number, edge: number, size: number, isCovered = false): number {
  if (!isCovered && from >= edge + size * EDGE && to <= edge + size * (1 - EDGE)) return 0;
  return (from + to) / 2 - (edge + size / 2);
}
