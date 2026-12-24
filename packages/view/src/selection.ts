import type { Block, BlockId, GridCell, Point, Selection } from "@molat/engine";
import { isTableCellType, isTableStructureType } from "@molat/engine";
import { ATOM_ATTR, ATOM_CHAR, BLOCK_ATTR, DEFERRED_ATTR, FILLER_ATTR, type BlockTree, type RenderedBlock } from "./render.ts";
import { cellsAround, cellsBetween, type CellPlace } from "./table.ts";

/** A DOM boundary point, as in Range and Selection. */
export interface DOMPosition {
  readonly node: Node;
  readonly offset: number;
}

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;

function isElement(node: Node): node is HTMLElement {
  return node.nodeType === ELEMENT_NODE;
}

function isAtom(node: Node): node is HTMLElement {
  return isElement(node) && node.hasAttribute(ATOM_ATTR);
}

/**
 * Visits the inline units of a text block's DOM in order: text nodes (their length) and atoms (1).
 * Stops when `visit` returns true, and at `stop`. Line fillers count as nothing.
 */
function forEachLeaf(root: Node, visit: (leaf: Node, size: number) => boolean | void, stop?: Node): boolean {
  for (let child = root.firstChild; child; child = child.nextSibling) {
    if (child === stop) return true;
    if (child.nodeType === TEXT_NODE) {
      if (visit(child, (child as Text).length)) return true;
    } else if (isElement(child)) {
      if (child.hasAttribute(FILLER_ATTR)) continue;
      if (isAtom(child)) {
        if (visit(child, 1)) return true;
      } else if (forEachLeaf(child, visit, stop)) return true;
    }
  }
  return false;
}

/** Units in `contentDOM` that come before `stop` (a node inside it). Comparing positions would go through all the siblings for each leaf. */
function unitsBefore(contentDOM: Node, stop: Node): number {
  let units = 0;
  forEachLeaf(
    contentDOM,
    (_leaf, size) => {
      units += size;
    },
    stop,
  );
  return units;
}

function totalUnits(contentDOM: Node): number {
  let units = 0;
  forEachLeaf(contentDOM, (_leaf, size) => {
    units += size;
  });
  return units;
}

/** The node right after the end of `node`'s subtree, within `root`; null at the end. */
function nodeAfter(node: Node, root: Node): Node | null {
  let n: Node | null = node;
  while (n && n !== root) {
    if (n.nextSibling) return n.nextSibling;
    n = n.parentNode;
  }
  return null;
}

/** The text of a text block as currently in the DOM, atoms as ATOM_CHAR. Used to read what an IME or the browser typed. */
export function textFromDOM(contentDOM: Node): string {
  let text = "";
  forEachLeaf(contentDOM, (leaf) => {
    text += leaf.nodeType === TEXT_NODE ? (leaf as Text).data : ATOM_CHAR;
  });
  return text;
}

/** The text nodes of a text block's DOM, in order, each with the units it holds: from `from` up to `to`. */
export function textNodesIn(contentDOM: Node): { readonly node: Text; readonly from: number; readonly to: number }[] {
  const nodes: { node: Text; from: number; to: number }[] = [];
  let units = 0;
  forEachLeaf(contentDOM, (leaf, size) => {
    if (leaf.nodeType === TEXT_NODE && size > 0) nodes.push({ node: leaf as Text, from: units, to: units + size });
    units += size;
  });
  return nodes;
}

/** Offset in units of a DOM boundary point inside a text block's contentDOM. */
export function offsetInBlock(contentDOM: HTMLElement, node: Node, offset: number): number {
  for (let n: Node | null = node; n && n !== contentDOM; n = n.parentNode) {
    if (isAtom(n)) return unitsBefore(contentDOM, n) + (offset === 0 && (n === node || n.firstChild === node || !n.firstChild) ? 0 : 1);
  }
  if (node.nodeType === TEXT_NODE) return unitsBefore(contentDOM, node) + Math.min(offset, (node as Text).length);
  const stop = node.childNodes[offset] ?? nodeAfter(node, contentDOM);
  return stop && contentDOM.contains(stop) ? unitsBefore(contentDOM, stop) : totalUnits(contentDOM);
}

/** The DOM boundary point for an offset in a text block. Prefers the end of a text node over the start of the next one. */
export function positionInBlock(contentDOM: HTMLElement, offset: number): DOMPosition {
  let remaining = Math.max(0, offset);
  let found: DOMPosition | undefined;
  let lastLeaf: Node | undefined;
  forEachLeaf(contentDOM, (leaf, size) => {
    lastLeaf = leaf;
    if (leaf.nodeType === TEXT_NODE) {
      if (remaining <= size) {
        found = { node: leaf, offset: remaining };
        return true;
      }
    } else if (remaining === 0) {
      found = { node: leaf.parentNode!, offset: indexOf(leaf) };
      return true;
    }
    remaining -= size;
  });
  if (found) return found;
  if (lastLeaf) {
    if (lastLeaf.nodeType === TEXT_NODE) return { node: lastLeaf, offset: (lastLeaf as Text).length };
    return { node: lastLeaf.parentNode!, offset: indexOf(lastLeaf) + 1 };
  }
  return { node: contentDOM, offset: 0 };
}

function indexOf(node: Node): number {
  let i = 0;
  for (let n = node.previousSibling; n; n = n.previousSibling) i++;
  return i;
}

interface CellEnds {
  readonly selection: Selection;
  readonly anchor: BlockId;
  readonly head: BlockId;
  readonly order: number;
}

type TextSelection = Extract<Selection, { kind: "text" }>;

/** Maps between DOM positions and Molat points for one rendered document. */
export class SelectionMapping {
  readonly #root: HTMLElement;
  readonly #tree: BlockTree;
  /**
   * The DOM range last set for a selection it wouldn't read back as: a block selection, as blocks under different
   * parents can't be told apart from a text range by shape, or text that ends in what a closed toggle hides.
   */
  #setRange: { selection: Selection; start: DOMPosition; end: DOMPosition; isInText?: boolean } | null = null;
  /** Where the DOM selection was when the model last had it. */
  #read: Pick<globalThis.Selection, "anchorNode" | "anchorOffset" | "focusNode" | "focusOffset"> | null = null;
  /**
   * The cell a cell selection started from and the one it reaches, which a blocks selection can't
   * say: as last read from the DOM, and as last set by the view. Reading the DOM to compare it with
   * a new selection must not forget the ends the view just set, so the two are kept apart.
   */
  #cellEndsRead: CellEnds | null = null;
  #cellEndsSet: CellEnds | null = null;
  #cellEndsCount = 0;

  /** The text selection someone made on screen, given the one the DOM's ends say. */
  readonly #asSelected: (selection: TextSelection) => TextSelection;

  constructor(root: HTMLElement, tree: BlockTree, asSelected: (selection: TextSelection) => TextSelection = (selection) => selection) {
    this.#root = root;
    this.#tree = tree;
    this.#asSelected = asSelected;
  }

  /** The rendered block whose element is `el`, if any. */
  #renderedAt(el: Element): RenderedBlock | undefined {
    const id = el.getAttribute(BLOCK_ATTR);
    const entry = id ? this.#tree.get(id) : undefined;
    return entry && entry.dom === el ? entry : undefined;
  }

  /** The innermost rendered block containing `node`. */
  blockAt(node: Node): RenderedBlock | undefined {
    for (let n: Node | null = node; n && n !== this.#root; n = n.parentNode) {
      if (isElement(n) && n.hasAttribute(BLOCK_ATTR)) {
        const entry = this.#renderedAt(n);
        if (entry) return entry;
      }
    }
    return undefined;
  }

  #textBlockAt(node: Node): RenderedBlock | undefined {
    const entry = isElement(node) ? this.#renderedAt(node) : undefined;
    return entry?.kind === "text" ? entry : undefined;
  }

  /** The next node in document order within the root (descending into children). */
  #next(node: Node): Node | null {
    return node.firstChild ?? nodeAfter(node, this.#root);
  }

  /** The previous node in document order within the root (a previous sibling's deepest last descendant, or the parent). */
  #previous(node: Node): Node | null {
    if (node.previousSibling) {
      let n: Node = node.previousSibling;
      while (n.lastChild) n = n.lastChild;
      return n;
    }
    return node.parentNode === this.#root ? null : node.parentNode;
  }

  /** First block at or after the boundary point (node, offset), in document order, that `matches`: any text block unless it says otherwise. */
  #blockAfter(node: Node, offset: number, matches: (entry: RenderedBlock) => boolean = isText): RenderedBlock | undefined {
    for (let n = node.childNodes[offset] ?? nodeAfter(node, this.#root); n; n = this.#next(n)) {
      const entry = isElement(n) ? this.#renderedAt(n) : undefined;
      if (entry && matches(entry)) return entry;
    }
    return undefined;
  }

  /** Last such block before the boundary point (node, offset), in document order. */
  #blockBefore(node: Node, offset: number, matches: (entry: RenderedBlock) => boolean = isText): RenderedBlock | undefined {
    const after = node.childNodes[offset] ?? nodeAfter(node, this.#root);
    let n: Node | null;
    if (after) n = this.#previous(after);
    else for (n = this.#root; n.lastChild; ) n = n.lastChild;
    for (; n && n !== this.#root; n = this.#previous(n)) {
      const entry = isElement(n) ? this.#renderedAt(n) : undefined;
      if (entry && matches(entry)) return entry;
    }
    return undefined;
  }

  /** The text blocks right before and after a block, in document order (as rendered). */
  textBlockNeighbours(id: BlockId): { before?: BlockId; after?: BlockId } {
    const entry = this.#tree.get(id);
    const parent = entry?.dom.parentNode;
    if (!entry || !parent) return {};
    const index = indexOf(entry.dom);
    const before = this.#blockBefore(parent, index)?.block.id;
    const after = this.#blockAfter(parent, index + 1)?.block.id;
    return { ...(before ? { before } : {}), ...(after ? { after } : {}) };
  }

  /** The start or end of the first or last text block behind a placeholder (`node`), or undefined for any other node. */
  #pointBehind(node: Node, end: "first" | "last"): Point | undefined {
    if (!isElement(node) || !node.hasAttribute(DEFERRED_ATTR)) return undefined;
    const text = this.#tree.textEndBehind(node, end);
    return text ? { blockId: text.id, offset: end === "first" ? 0 : text.length } : undefined;
  }

  /** The first text position at or after the boundary point, counting blocks not drawn yet. */
  #pointAfter(node: Node, offset: number): Point | undefined {
    for (let n = node.childNodes[offset] ?? nodeAfter(node, this.#root); n; n = this.#next(n)) {
      const entry = this.#textBlockAt(n);
      if (entry) return { blockId: entry.block.id, offset: 0 };
      const behind = this.#pointBehind(n, "first");
      if (behind) return behind;
    }
    return undefined;
  }

  /** The last text position before the boundary point, counting blocks not drawn yet. */
  #pointBefore(node: Node, offset: number): Point | undefined {
    const after = node.childNodes[offset] ?? nodeAfter(node, this.#root);
    let n: Node | null;
    if (after) n = this.#previous(after);
    else for (n = this.#root; n.lastChild; ) n = n.lastChild;
    for (; n && n !== this.#root; n = this.#previous(n)) {
      const entry = this.#textBlockAt(n);
      if (entry) return { blockId: entry.block.id, offset: totalUnits(entry.contentDOM) };
      const behind = this.#pointBehind(n, "last");
      if (behind) return behind;
    }
    return undefined;
  }

  /** The point for a DOM boundary point, or null when it is outside the view or no text block is near. */
  pointFromDOM(node: Node, offset: number): Point | null {
    if (!this.#root.contains(node)) return null;
    // Inside a placeholder: the start of the first text block it holds the place of (or the nearest after it).
    for (let n: Node | null = node; n && n !== this.#root; n = n.parentNode) {
      if (isElement(n) && n.hasAttribute(DEFERRED_ATTR)) return this.#pointBehind(n, "first") ?? this.#pointAfter(n.parentNode!, indexOf(n) + 1) ?? this.#pointBefore(n.parentNode!, indexOf(n)) ?? null;
    }
    const block = this.blockAt(node);
    if (block?.kind === "text") {
      const { contentDOM } = block;
      if (contentDOM.contains(node)) return { blockId: block.block.id, offset: offsetInBlock(contentDOM, node, offset) };
      // In the block's own decoration (e.g. <pre> around <code>): snap to the nearer edge.
      let isBefore: boolean;
      if (node.contains(contentDOM)) {
        // An ancestor counts as "preceding"; the boundary sits just before child `offset` instead.
        const child = node.childNodes[offset];
        isBefore = !!child && (child.contains(contentDOM) || !!(contentDOM.compareDocumentPosition(child) & Node.DOCUMENT_POSITION_PRECEDING));
      } else {
        isBefore = !!(contentDOM.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING);
      }
      return { blockId: block.block.id, offset: isBefore ? 0 : totalUnits(contentDOM) };
    }
    let target = node;
    let targetOffset = offset;
    if (block) {
      // Inside an atom block or a container's decoration: resolve from the block's own boundary.
      target = block.dom.parentNode!;
      targetOffset = indexOf(block.dom) + (offset > 0 && block.kind === "atom" ? 1 : 0);
      if (block.kind === "container" && block.contentDOM.contains(node)) {
        target = node;
        targetOffset = offset;
      }
    }
    // Between blocks, snap forward; at the end of a container, snap back into its last text block.
    const atEnd = !target.childNodes[targetOffset];
    const after = () => this.#pointAfter(target, targetOffset);
    const before = () => this.#pointBefore(target, targetOffset);
    return (atEnd ? before() ?? after() : after() ?? before()) ?? null;
  }

  /** The DOM position of a point, or null when its block is not rendered as a text block. */
  domFromPoint(point: Point): DOMPosition | null {
    const block = this.#tree.get(point.blockId);
    if (!block || block.kind !== "text") return null;
    return positionInBlock(block.contentDOM, point.offset);
  }

  /** The text blocks from one to the other (either order), in document order. */
  textBlocksBetween(aId: BlockId, bId: BlockId): RenderedBlock[] {
    let first = this.#tree.get(aId);
    let last = this.#tree.get(bId);
    if (!first || !last) return [];
    if (first === last) return first.kind === "text" ? [first] : [];
    if (first.dom.compareDocumentPosition(last.dom) & Node.DOCUMENT_POSITION_PRECEDING) [first, last] = [last, first];
    const blocks: RenderedBlock[] = first.kind === "text" ? [first] : [];
    for (let n = nodeAfter(first.dom, this.#root); n; n = this.#next(n)) {
      const entry = this.#textBlockAt(n);
      if (!entry) continue;
      blocks.push(entry);
      if (entry === last) break;
    }
    return blocks;
  }

  /**
   * Blocks wholly covered by a range whose ends sit between blocks of one parent. A placeholder
   * counts as the undrawn blocks behind it.
   */
  #blocksFromRange(range: Range): BlockId[] | null {
    const { startContainer: sc, startOffset: so, endContainer: ec, endOffset: eo } = range;
    if (sc !== ec || !isElement(sc) || eo <= so) return null;
    if (this.blockAt(sc)?.kind === "text") return null;
    const ids: BlockId[] = [];
    for (let i = so; i < eo; i++) {
      const child = sc.childNodes[i];
      if (!child || !isElement(child)) return null;
      const entry = this.#renderedAt(child);
      if (entry) {
        ids.push(entry.block.id);
        continue;
      }
      const behind = child.hasAttribute(DEFERRED_ATTR) ? this.#tree.blocksBehind(child) : [];
      if (behind.length === 0) return null;
      for (const block of behind) ids.push(block.id);
    }
    return ids;
  }

  /** The selection `range` was put in the DOM for, if it was. */
  #selectionSetAs(range: Range): Selection | null {
    const set = this.#setRange;
    const isSame =
      set &&
      range.startContainer === set.start.node && range.startOffset === set.start.offset &&
      range.endContainer === set.end.node && range.endOffset === set.end.offset;
    return isSame ? set.selection : null;
  }

  /** The DOM range around the blocks from the first to the last, or null when they aren't rendered. */
  #rangeAround({ blockIds }: Selection & { kind: "blocks" }): Range | null {
    const first = this.#tree.get(blockIds[0]!);
    const last = this.#tree.get(blockIds[blockIds.length - 1]!);
    if (!first?.dom.parentNode || !last?.dom.parentNode) return null;
    const range = this.#root.ownerDocument.createRange();
    range.setStart(first.dom.parentNode, indexOf(first.dom));
    range.setEnd(last.dom.parentNode, indexOf(last.dom) + 1);
    return range;
  }

  /**
   * The range from the first to the last drawn text in several blocks or in one that holds others, or null for one block
   * of text, a table or its cells, or blocks without text. Chromium can't go on from a range that starts or ends beside an
   * image: a click or an arrow leaves it as it is.
   */
  #textIn({ blockIds }: Selection & { kind: "blocks" }, around: Range): Range | null {
    const block = this.#tree.get(blockIds[0]!)?.block;
    if (!block || isTableStructureType(block.type)) return null;
    if (blockIds.length < 2 && (!block.children || block.type === "table")) return null;
    const first = this.#blockAfter(around.startContainer, around.startOffset);
    const last = this.#blockBefore(around.endContainer, around.endOffset);
    if (!first || !last || !around.intersectsNode(first.dom) || !around.intersectsNode(last.dom)) return null;
    const start = positionInBlock(first.contentDOM, 0);
    const end = positionInBlock(last.contentDOM, totalUnits(last.contentDOM));
    const range = this.#root.ownerDocument.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return range;
  }

  /**
   * A caret in the nearest text that shows, for blocks without text right before them, as the second of two images.
   * There, Chromium sends no input for a key, or with no text after them either, moves the selection to the start of the
   * document. Null when there is text right before them, for cells, or in a document without text.
   */
  #caretNear({ blockIds }: Selection & { kind: "blocks" }, around: Range): Range | null {
    if (isTableStructureType(this.#tree.get(blockIds[0]!)?.block.type ?? "")) return null;
    const { startContainer, startOffset, endContainer, endOffset } = around;
    const before = this.#blockBefore(startContainer, startOffset, isLeaf);
    if (before && isShownText(before)) return null;
    const textBefore = this.#blockBefore(startContainer, startOffset, isShownText);
    const near = textBefore ?? this.#blockAfter(endContainer, endOffset, isShownText);
    if (!near) return null;
    const { node, offset } = positionInBlock(near.contentDOM, textBefore ? totalUnits(near.contentDOM) : 0);
    const range = this.#root.ownerDocument.createRange();
    range.setStart(node, offset);
    return range;
  }

  /** Whether `selection` is blocks the browser's caret stands for from the text nearest to them. */
  isInTextNearby(selection: Selection): selection is Selection & { kind: "blocks" } {
    const around = selection.kind === "blocks" && this.#rangeAround(selection);
    return around ? this.#textIn(selection, around) === null && this.#caretNear(selection, around) !== null : false;
  }

  /** The nearest text that shows after some blocks, or before them. */
  textBeside(selection: Selection & { kind: "blocks" }, isAfter: boolean): Block | null {
    const around = this.#rangeAround(selection);
    if (!around) return null;
    const text = isAfter
      ? this.#blockAfter(around.endContainer, around.endOffset, isShownText)
      : this.#blockBefore(around.startContainer, around.startOffset, isShownText);
    return text?.block ?? null;
  }

  /**
   * After a double or triple click in a block of text: ends the DOM selection where the text does, when a block without
   * text, as an image, is next. Chromium takes it past those, to the next text. Returns whether it did.
   */
  endSelectionBeforeAtom({ dom, contentDOM }: RenderedBlock): boolean {
    const sel = this.#root.ownerDocument.getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode || !contentDOM.contains(sel.anchorNode) || contentDOM.contains(sel.focusNode)) return false;
    const next = this.#blockAfter(dom.parentNode!, indexOf(dom) + 1, (entry) => isLeaf(entry) && (entry.dom.checkVisibility?.() ?? true));
    if (next?.kind !== "atom") return false;
    const end = positionInBlock(contentDOM, totalUnits(contentDOM));
    sel.setBaseAndExtent(sel.anchorNode, sel.anchorOffset, end.node, end.offset);
    return true;
  }

  /** The DOM range around the blocks that are selected, which the DOM selection can be only a part of. Null when it isn't blocks. */
  rangeAroundSelected(): Range | null {
    const selection = this.selectionFromDOM();
    return selection?.kind === "blocks" ? this.#rangeAround(selection) : null;
  }

  /**
   * After a click: a caret the browser left where it was, in blocks with no more text than an empty line or in the text
   * nearest to them, is only a caret again. Returns whether it stood for the blocks.
   */
  forgetBlocksAtCaret(): boolean {
    if (!this.#setRange?.isInText || !this.#root.ownerDocument.getSelection()?.isCollapsed) return false;
    this.#setRange = null;
    return true;
  }

  /**
   * For a key that takes the caret out of a selection of several blocks: what puts it at that end of their text if the
   * browser, once it has handled the key, left no caret in text, as Chromium does beside an image. Null when no such selection is held.
   */
  leavingBlocks(end: "start" | "end"): (() => void) | null {
    const held = this.#setRange;
    if (!held?.isInText) return null;
    return () => {
      const sel = this.#root.ownerDocument.getSelection();
      if (!sel) return;
      const isInText = sel.isCollapsed && sel.focusNode && this.blockAt(sel.focusNode)?.kind === "text";
      if (!isInText) sel.collapse(held[end].node, held[end].offset);
      this.#setRange = null;
    };
  }

  /** The Molat selection the DOM selection stands for, or null when the DOM selection is outside the view. */
  selectionFromDOM(): Selection | null {
    const sel = this.#root.ownerDocument.getSelection();
    if (!sel || sel.rangeCount === 0 || !sel.anchorNode || !sel.focusNode) return null;
    if (!this.#root.contains(sel.anchorNode) || !this.#root.contains(sel.focusNode)) return null;
    const range = sel.getRangeAt(0);
    const set = this.#selectionSetAs(range);
    if (set) return set;
    if (sel.rangeCount > 1) return this.#cellRanges(sel);
    const blockIds = this.#blocksFromRange(range);
    if (blockIds) return { kind: "blocks", blockIds };
    if (sel.isCollapsed) {
      const atomBlock = this.blockAt(sel.anchorNode);
      if (atomBlock?.kind === "atom") return { kind: "blocks", blockIds: [atomBlock.block.id] };
    }
    const text = this.textFromDOM();
    return text && (this.#cellSelection(text.anchor.blockId, text.head.blockId) ?? this.#asSelected(text));
  }

  /** The points the ends of the DOM selection are at, whatever is hidden between them. */
  textFromDOM(): TextSelection | null {
    const sel = this.#root.ownerDocument.getSelection();
    const anchor = sel?.anchorNode && this.pointFromDOM(sel.anchorNode, sel.anchorOffset);
    const head = sel?.focusNode && this.pointFromDOM(sel.focusNode, sel.focusOffset);
    return anchor && head ? { kind: "text", anchor, head } : null;
  }

  /** The cells a block is in, innermost first, each with its table's grid. */
  cellsAround(id: BlockId): CellPlace[] {
    return cellsAround((blockId) => this.#tree.get(blockId), this.#root, id, BLOCK_ATTR);
  }

  /**
   * A range from one cell of a table to another (a drag, Shift+arrows) selects the cells of the
   * rectangle between them, as a blocks selection the table commands act on. Ends in one cell, or
   * not both in one table, stay a text selection.
   */
  #cellSelection(anchorId: BlockId, headId: BlockId): Selection | null {
    if (anchorId === headId) return null;
    const heads = this.cellsAround(headId);
    if (heads.length === 0) return null;
    for (const a of this.cellsAround(anchorId)) {
      const h = heads.find((cell) => cell.table === a.table);
      if (!h) continue;
      if (h.place.block.id === a.place.block.id) return null;
      const selection: Selection = { kind: "blocks", blockIds: cellsBetween(a.grid, a.place, h.place) };
      this.#cellEndsRead = { selection, anchor: a.place.block.id, head: h.place.block.id, order: ++this.#cellEndsCount };
      return selection;
    }
    return null;
  }

  /**
   * Firefox turns a drag across cells into its own cell selection: one range per selected cell, each
   * around a `<td>`. Cells of one table read as the rectangle around them, from the first range's
   * cell to the last's; anything else reads as nothing, and the model selection stays as it was.
   */
  #cellRanges(sel: globalThis.Selection): Selection | null {
    let table: CellPlace | undefined;
    let first: GridCell | undefined;
    let last: GridCell | undefined;
    let [top, left, bottom, right] = [Infinity, Infinity, -1, -1];
    for (let i = 0; i < sel.rangeCount; i++) {
      for (const id of this.#blocksFromRange(sel.getRangeAt(i)) ?? []) {
        const block = this.#tree.get(id)?.block;
        if (!block || !isTableCellType(block.type)) continue;
        table ??= this.cellsAround(id).find((cell) => cell.place.block.id === id);
        const place = table?.grid.placeOfCell(id);
        if (!place) continue;
        first ??= place;
        last = place;
        top = Math.min(top, place.row);
        left = Math.min(left, place.column);
        bottom = Math.max(bottom, place.row + place.rowspan - 1);
        right = Math.max(right, place.column + place.colspan - 1);
      }
    }
    if (!table || !first || !last) return null;
    const box: GridCell = { ...first, row: top, column: left, rowspan: bottom - top + 1, colspan: right - left + 1 };
    const selection: Selection = { kind: "blocks", blockIds: cellsBetween(table.grid, box, box) };
    this.#cellEndsRead = { selection, anchor: first.block.id, head: last.block.id, order: ++this.#cellEndsCount };
    return selection;
  }

  /** Records which cells a cell selection runs from and to. */
  noteCellEnds(selection: Selection, anchor: BlockId, head: BlockId): void {
    this.#cellEndsSet = { selection, anchor, head, order: ++this.#cellEndsCount };
  }

  /** The cells a selection of cells runs from and to, or null when it isn't one. */
  cellEnds(selection: Selection): { anchor: BlockId; head: BlockId } | null {
    if (selection.kind !== "blocks") return null;
    const matching = [this.#cellEndsRead, this.#cellEndsSet].filter((ends): ends is CellEnds => !!ends && sameSelection(ends.selection, selection));
    const ends = matching.sort((a, b) => b.order - a.order)[0];
    if (ends) return { anchor: ends.anchor, head: ends.head };
    if (!selection.blockIds.every((id) => isTableCellType(this.#tree.get(id)?.block.type ?? ""))) return null;
    return { anchor: selection.blockIds[0]!, head: selection.blockIds[selection.blockIds.length - 1]! };
  }

  /** Remembers where the DOM selection is: the model has it, whether it was read from there or put there. */
  markDOMSelectionRead(): void {
    const sel = this.#root.ownerDocument.getSelection();
    // Once the selection has moved, text selected by hand is only that, also where it is what blocks were put in the DOM as.
    if (this.#setRange?.selection.kind === "blocks" && sel && sel.rangeCount > 0 && !this.#selectionSetAs(sel.getRangeAt(0))) this.#setRange = null;
    this.#read = sel && { anchorNode: sel.anchorNode, anchorOffset: sel.anchorOffset, focusNode: sel.focusNode, focusOffset: sel.focusOffset };
  }

  /** Whether the browser moved the DOM selection since the model last had it (selectionchange fires late). */
  hasUnreadDOMSelection(): boolean {
    const sel = this.#root.ownerDocument.getSelection();
    const read = this.#read;
    if (!sel) return false;
    return !read || sel.anchorNode !== read.anchorNode || sel.anchorOffset !== read.anchorOffset || sel.focusNode !== read.focusNode || sel.focusOffset !== read.focusOffset;
  }

  /**
   * Puts the DOM selection where `selection` says. Does nothing if the DOM already maps to it. A DOM range can map to a
   * caret (see `asShown`): it stays, so Shift+arrows go on from it, unless `isExact`, as before an edit made in the DOM.
   * `isExact` also puts a caret that is between blocks into the text it stands for, while the text has the focus: from a
   * control inside the view it would take it.
   */
  setDOMSelection(selection: Selection, isExact = false): void {
    this.#moveDOMSelection(selection, isExact);
    this.markDOMSelectionRead();
  }

  /** Whether the browser's caret is only next to the text `selection` has it in, as after the block it was in is removed. */
  #isCaretBetweenBlocks(sel: globalThis.Selection, selection: Selection): boolean {
    if (selection.kind !== "text" || !sel.isCollapsed || this.#root.ownerDocument.activeElement !== this.#root) return false;
    const block = this.#tree.get(selection.head.blockId);
    return block?.kind === "text" && !block.contentDOM.contains(sel.focusNode);
  }

  #moveDOMSelection(selection: Selection, isExact: boolean): void {
    const current = this.selectionFromDOM();
    const sel = this.#root.ownerDocument.getSelection();
    if (!sel) return;
    const isRangeForCaret = isExact && !sel.isCollapsed && selection.kind === "text" && samePoint(selection.anchor, selection.head);
    if (current && sameSelection(current, selection) && !isRangeForCaret && !(isExact && this.#isCaretBetweenBlocks(sel, selection))) return;
    if (selection.kind === "text") {
      const anchor = this.domFromPoint(selection.anchor);
      const head = this.domFromPoint(selection.head);
      if (!anchor || !head) return;
      const isKept = sameSelection(this.#asSelected(selection), selection);
      // Recorded first, as below.
      this.#setRange = isKept ? null : { selection, ...inOrder(anchor, head) };
      sel.setBaseAndExtent(anchor.node, anchor.offset, head.node, head.offset);
      return;
    }
    const around = this.#rangeAround(selection);
    if (!around) return;
    const text = this.#textIn(selection, around) ?? this.#caretNear(selection, around);
    const range = text ?? around;
    const set = { selection, isInText: text !== null, start: { node: range.startContainer, offset: range.startOffset }, end: { node: range.endContainer, offset: range.endOffset } };
    // Recorded first: a selectionchange that fires during the call must already read it back as this selection.
    this.#setRange = set;
    sel.setBaseAndExtent(set.start.node, set.start.offset, set.end.node, set.end.offset);
    this.#setRange = set;
  }
}

const isText = (entry: RenderedBlock): boolean => entry.kind === "text";
const isLeaf = (entry: RenderedBlock): boolean => entry.kind !== "container";
/** Whether a block is text that isn't in something hidden. */
const isShownText = (entry: RenderedBlock): boolean => isText(entry) && (entry.dom.checkVisibility?.() ?? true);

/** Two DOM positions as the start and end of the range between them. */
function inOrder(a: DOMPosition, b: DOMPosition): { start: DOMPosition; end: DOMPosition } {
  const range = a.node.ownerDocument!.createRange();
  range.setStart(a.node, a.offset);
  range.setEnd(b.node, b.offset);
  // An end set before the start takes the start along.
  return range.startContainer === a.node && range.startOffset === a.offset ? { start: a, end: b } : { start: b, end: a };
}

export function samePoint(a: Point, b: Point): boolean {
  return a.blockId === b.blockId && a.offset === b.offset;
}

export function sameSelection(a: Selection, b: Selection): boolean {
  if (a.kind === "text" && b.kind === "text") return samePoint(a.anchor, b.anchor) && samePoint(a.head, b.head);
  if (a.kind === "blocks" && b.kind === "blocks") {
    return a.blockIds.length === b.blockIds.length && a.blockIds.every((id, i) => id === b.blockIds[i]);
  }
  return false;
}

export function isCaret(selection: Selection): selection is Selection & { kind: "text" } {
  return selection.kind === "text" && selection.anchor.blockId === selection.head.blockId && selection.anchor.offset === selection.head.offset;
}
