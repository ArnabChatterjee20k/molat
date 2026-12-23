// A toggle: its title line and, indented like it, the blocks under it. In the editor a button beside the title shows and
// hides them; elsewhere (renderReadOnly, a copy) they always show. Which ones are open is this view's, not the document's.
import { findBlock, findPlace, TOGGLE, type Block, type BlockId, type Doc, type Operation, type Selection } from "@molat/engine";
import { blockText, type BlockRenderer } from "./render.ts";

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
   * A selection as it looks on screen. From the title of a closed toggle to the start of the next line that shows (a
   * triple click, Shift+Right at the title's end), only the title looks selected, so the hidden blocks aren't in it.
   */
  asShown(doc: Doc, selection: TextSelection): TextSelection {
    if (selection.anchor.blockId === selection.head.blockId) return selection;
    const { anchor, head } = selection;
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

  /** The text block after what the closed toggle titled by `titleId` hides, when `titleId` ends such a title. */
  #showsNextAfter(doc: Doc, titleId: BlockId): BlockId | null {
    const hidden = blockAfter(doc, titleId);
    const toggle = hidden && this.hiding(doc, hidden.id);
    if (!toggle || this.hiding(doc, titleId)) return null;
    let next = blockAfter(doc, toggle.id);
    while (next?.children?.[0]) next = next.children[0];
    return next?.id ?? null;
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

/** The block after a block and everything in it, in reading order. */
function blockAfter(doc: Doc, id: BlockId): Block | null {
  for (let place = findPlace(doc, id); place; place = place.parentId === null ? undefined : findPlace(doc, place.parentId)) {
    const siblings = place.parentId === null ? doc.blocks : (findBlock(doc, place.parentId)?.children ?? []);
    const next = siblings[place.index + 1];
    if (next) return next;
  }
  return null;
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

/** Whether a range runs over blocks a closed toggle in `root` hides, which the browser's own copy leaves out. */
export function coversClosedToggle(range: Range, root: Element): boolean {
  return [...root.querySelectorAll(`[${TOGGLE_OPEN_ATTR}="false"]`)].some((toggle) => range.intersectsNode(toggle));
}
