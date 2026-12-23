// A toggle: its title line and, indented like it, the blocks under it. In the editor a button beside the title shows and
// hides them; elsewhere (renderReadOnly, a copy) they always show. Which ones are open is this view's, not the document's.
import { findBlock, findPlace, TOGGLE, wholeDocSelection, type Block, type BlockId, type Doc, type Operation, type Selection } from "@molat/engine";
import { blockText, type BlockRenderer } from "./render.ts";
import { textEnds } from "./table.ts";

/** On a toggle's element in the editor: whether what is under its title shows. The stylesheet hides it by this. */
export const TOGGLE_OPEN_ATTR = "data-toggle-open";
const BUTTON_CLASS = "molat-toggle-button";

export const renderToggle: BlockRenderer = (_block, document) => {
  const dom = document.createElement("div");
  dom.dataset.type = TOGGLE;
  const body = document.createElement("div");
  dom.append(body);
  return { dom, contentDOM: body };
};

/** What a toggle's button asks of the view it is in. */
export interface ToggleHost {
  readonly isReadOnly: boolean;
  isToggleOpen(blockId: BlockId): boolean;
  setToggleOpen(blockId: BlockId, isOpen: boolean): void;
}

/** Draws a toggle with the button that opens and closes it. */
export function toggleRenderer(host: ToggleHost): BlockRenderer {
  return (block, document) => {
    const drawn = renderToggle(block, document);
    const button = document.createElement("button");
    button.type = "button";
    button.className = BUTTON_CLASS;
    button.contentEditable = "false";
    button.tabIndex = tabIndexOf(host.isReadOnly);
    button.setAttribute("aria-label", "Show or hide what is under this title");
    // A press leaves the focus and the caret where they are.
    button.addEventListener("mousedown", (event) => event.preventDefault());
    button.addEventListener("click", () => host.setToggleOpen(block.id, !host.isToggleOpen(block.id)));
    drawn.dom.prepend(button);
    showToggleOpen(drawn.dom, host.isToggleOpen(block.id));
    return drawn;
  };
}

/** Shows a toggle's element as open or closed. */
export function showToggleOpen(dom: HTMLElement, isOpen: boolean): void {
  dom.setAttribute(TOGGLE_OPEN_ATTR, String(isOpen));
  dom.querySelector(`:scope > .${BUTTON_CLASS}`)?.setAttribute("aria-expanded", String(isOpen));
}

/** While editing, Mod+Enter opens and closes the caret's toggle, so Tab goes past the buttons; a reader has no caret and tabs to them. */
const tabIndexOf = (isReadOnly: boolean): number => (isReadOnly ? 0 : -1);

export function setToggleButtonsReadOnly(root: Element, isReadOnly: boolean): void {
  for (const button of root.querySelectorAll<HTMLElement>(`.${BUTTON_CLASS}`)) button.tabIndex = tabIndexOf(isReadOnly);
}

type TextSelection = Extract<Selection, { kind: "text" }>;

/** Which toggles are open in one view. A toggle is closed until someone opens it, makes it, or works in what it hides. */
export class OpenToggles {
  readonly #open = new Set<BlockId>();

  has(id: BlockId): boolean {
    return this.#open.has(id);
  }

  set(id: BlockId, isOpen: boolean): void {
    if (isOpen) this.#open.add(id);
    else this.#open.delete(id);
  }

  /** Opens the toggles these operations put in the document: whoever just made one goes on writing in it. */
  openInserted(ops: readonly Operation[]): void {
    const stack = ops.flatMap((op) => (op.type === "insert_block" ? [op.block] : []));
    for (let block = stack.pop(); block; block = stack.pop()) {
      if (block.type === TOGGLE) this.#open.add(block.id);
      if (block.children) for (const child of block.children) stack.push(child);
    }
  }

  /** The outermost closed toggle that hides a block, or null when it shows. */
  hiding(doc: Doc, id: BlockId): Block | null {
    let outermost: Block | null = null;
    for (const toggle of togglesOver(doc, id)) if (!this.#open.has(toggle)) outermost = findBlock(doc, toggle) ?? null;
    return outermost;
  }

  /**
   * The selection someone made on screen: everything that shows, from the first line to the last, is the whole document,
   * with what closed toggles hide at its end. Anything less is as it looks. A selection made in a toggle's own title never takes what the toggle hides.
   */
  asSelected(doc: Doc, selection: TextSelection): TextSelection {
    const whole = wholeDocSelection(doc);
    const hiding = whole.kind === "text" ? this.hiding(doc, whole.head.blockId) : null;
    if (whole.kind !== "text" || !hiding || selection.anchor.blockId === selection.head.blockId) return this.asShown(doc, selection);
    const { anchor, head } = selection;
    const isHeadLast = isBefore(doc, anchor.blockId, head.blockId);
    const [first, last] = isHeadLast ? [anchor, head] : [head, anchor];
    const line = this.#lastLineBeforeHidden(doc, hiding);
    const isAtEnd = this.hiding(doc, last.blockId)?.id === hiding.id || (line?.id === last.blockId && last.offset >= blockText(line).length);
    if (!isAtEnd || first.blockId !== whole.anchor.blockId || first.offset > 0 || isWithin(doc, first.blockId, hiding.id)) return this.asShown(doc, selection);
    return isHeadLast ? { kind: "text", anchor, head: whole.head } : { kind: "text", anchor: whole.head, head };
  }

  /**
   * A selection as it looks on screen. From the title of a closed toggle to the start of the next line that shows (a
   * triple click, Shift+Right at the title's end), only the title looks selected, so the hidden blocks aren't in it. Nor
   * are they when it ends in one, as with no line of text after them: it ends with the last line that shows before them.
   */
  asShown(doc: Doc, selection: TextSelection): TextSelection {
    if (selection.anchor.blockId === selection.head.blockId) return selection;
    const { anchor, head } = selection;
    const isHeadLast = isBefore(doc, anchor.blockId, head.blockId);
    const [first, last] = isHeadLast ? [anchor, head] : [head, anchor];
    const hiding = this.hiding(doc, last.blockId);
    if (hiding && !this.hiding(doc, first.blockId)) {
      const line = this.#lastLineBeforeHidden(doc, hiding);
      if (!line) return selection;
      const end = { blockId: line.id, offset: blockText(line).length };
      if (line.id === first.blockId && first.offset >= end.offset) return { kind: "text", anchor: first, head: first };
      return isHeadLast ? { kind: "text", anchor, head: end } : { kind: "text", anchor: end, head };
    }
    const isBackward = anchor.offset === 0 && this.#showsNextAfter(doc, head.blockId) === anchor.blockId;
    if (!isBackward && (head.offset !== 0 || this.#showsNextAfter(doc, anchor.blockId) !== head.blockId)) return selection;
    const from = isBackward ? head : anchor;
    const title = findBlock(doc, from.blockId);
    if (!title) return selection;
    const end = { blockId: from.blockId, offset: blockText(title).length };
    // Nothing looks selected: it is a caret where the selection was made from.
    if (from.offset >= end.offset) return { kind: "text", anchor, head: anchor };
    return isBackward ? { kind: "text", anchor: end, head } : { kind: "text", anchor, head: end };
  }

  /**
   * The next line of text that shows after a closed toggle's title; null when `titleId` isn't one. Dividers and
   * pictures between them are passed over: a browser ends a triple click after them.
   */
  #showsNextAfter(doc: Doc, titleId: BlockId): BlockId | null {
    let next = blockAfter(doc, titleId);
    if (!next || !this.hiding(doc, next.id) || this.hiding(doc, titleId)) return null;
    while (next) {
      const toggle = this.hiding(doc, next.id);
      if (!toggle && next.content) return next.id;
      next = toggle || !next.children?.[0] ? blockAfter(doc, (toggle ?? next).id) : next.children[0];
    }
    return null;
  }

  /** The last line of text that shows before what a closed toggle hides: its title, or a line further up when that is a divider or picture. */
  #lastLineBeforeHidden(doc: Doc, toggle: Block): Block | null {
    const inTitle = this.#lastLineIn(toggle);
    if (inTitle) return inTitle;
    for (let place = findPlace(doc, toggle.id); place; place = place.parentId === null ? undefined : findPlace(doc, place.parentId)) {
      const siblings = place.parentId === null ? doc.blocks : (findBlock(doc, place.parentId)?.children ?? []);
      for (let i = place.index - 1; i >= 0; i--) {
        const line = this.#lastLineIn(siblings[i]!);
        if (line) return line;
      }
    }
    return null;
  }

  /** The first and last lines of text that show in a block; null when none does. */
  shownEnds(block: Block): { first: Block; last: Block } | null {
    const last = this.#lastLineIn(block);
    return last && { first: textEnds(block)!.first, last };
  }

  /** The last line of text that shows in a block. */
  #lastLineIn(block: Block): Block | null {
    const stack = [block];
    for (let next = stack.pop(); next; next = stack.pop()) {
      if (next.content) return next;
      const shown = next.type === TOGGLE && !this.#open.has(next.id) ? next.children?.slice(0, 1) : next.children;
      for (const child of shown ?? []) stack.push(child);
    }
    return null;
  }

  /** Opens the closed toggles that hide the whole selection. Returns the ones it opened. */
  openAround(doc: Doc, selection: Selection): BlockId[] {
    const [anchor, head] = selection.kind === "text" ? [selection.anchor.blockId, selection.head.blockId] : [selection.blockIds[0], selection.blockIds.at(-1)];
    if (anchor === undefined || head === undefined) return [];
    let hiding = togglesOver(doc, head).filter((id) => !this.#open.has(id));
    if (hiding.length > 0 && anchor !== head) {
      const overAnchor = new Set(togglesOver(doc, anchor));
      hiding = hiding.filter((id) => overAnchor.has(id));
    }
    for (const id of hiding) this.#open.add(id);
    return hiding;
  }
}

/** The closed toggles in `root` that a selection from `first` to `last`, two blocks' elements in either order, takes with all they hide. */
export function closedTogglesBetween(root: Element, first: Element, last: Element): HTMLElement[] {
  const [from, to] = first.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING ? [first, last] : [last, first];
  const isAfter = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  return [...root.querySelectorAll<HTMLElement>(`[${TOGGLE_OPEN_ATTR}="false"]`)].filter((toggle) => {
    const hidden = toggle.lastElementChild?.children[1];
    return hidden !== undefined && isAfter(from, hidden) && isAfter(toggle, to) && (hidden === to || isAfter(hidden, to));
  });
}

/** The block after a block and everything in it, in reading order. */
function blockAfter(doc: Doc, id: BlockId): Block | null {
  for (let place = findPlace(doc, id); place; place = place.parentId === null ? undefined : findPlace(doc, place.parentId)) {
    const siblings = place.parentId === null ? doc.blocks : (findBlock(doc, place.parentId)?.children ?? []);
    const next = siblings[place.index + 1];
    if (next) return next;
  }
  return null;
}

/** Whether a block comes before another in reading order. Neither holds the other. */
function isBefore(doc: Doc, id: BlockId, other: BlockId): boolean {
  const [path, otherPath] = [id, other].map((each) => {
    const indexes: number[] = [];
    for (let place = findPlace(doc, each); place; place = place.parentId === null ? undefined : findPlace(doc, place.parentId)) indexes.unshift(place.index);
    return indexes;
  }) as [number[], number[]];
  const at = path.findIndex((index, i) => index !== otherPath[i]);
  return at !== -1 && path[at]! < (otherPath[at] ?? -1);
}

/** Whether a block is somewhere in another. */
function isWithin(doc: Doc, id: BlockId, other: BlockId): boolean {
  for (let place = findPlace(doc, id); place?.parentId != null; place = findPlace(doc, place.parentId)) if (place.parentId === other) return true;
  return false;
}

/** The toggles a block is under the title of, innermost first. */
function togglesOver(doc: Doc, id: BlockId): BlockId[] {
  const over: BlockId[] = [];
  for (let place = findPlace(doc, id); place?.parentId != null; place = findPlace(doc, place.parentId)) {
    if (place.index > 0 && findBlock(doc, place.parentId)?.type === TOGGLE) over.push(place.parentId);
  }
  return over;
}

/** The toggle Mod+Enter acts on: the innermost one a block is in, unless a to-do item is nearer, which it ticks instead. */
export function toggleAround(doc: Doc, id: BlockId): Block | null {
  for (let current: BlockId | null | undefined = id; current != null; current = findPlace(doc, current)?.parentId) {
    const block = findBlock(doc, current);
    if (block?.type === "task_item") return null;
    if (block?.type === TOGGLE) return block;
  }
  return null;
}
