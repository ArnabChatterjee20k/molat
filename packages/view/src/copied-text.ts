// What a copy, cut or drag puts on the clipboard: the text and its own formatting, without how the view
// shows what is pending on it (suggestions and comments).
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK } from "@molat/engine";
import { ATOM_ATTR, BLOCK_ATTR, FILLER_ATTR } from "./render.ts";
import { SUGGESTED_CHANGE_ATTR, unmarkSuggestedBlock } from "./suggested-blocks.ts";

const REVIEW_MARKS = [COMMENT_MARK, INSERTION_MARK, DELETION_MARK].map((type) => `[data-mark="${type}"]`).join(", ");
/** Blocks that say what a part of their text or children is, as the browser's own copy keeps them. */
const STRUCTURE = "h1, h2, h3, h4, h5, h6, pre, ul, ol, tr, .molat-table";

/**
 * The content of a range inside `root`, in a <div> of `doc`. Marks around the whole range are kept, and
 * so is a heading, code block, list or table the range is inside of, and the list of an item the
 * range covers all of. A task's text comes without its list, as in the browser's own copy. So does that of any item when
 * the selection began in `before`, a block outside its list.
 */
export function contentOf(range: Range, root: HTMLElement, doc: Document, before?: Element): HTMLElement {
  let content: Node = doc.importNode(range.cloneContents(), true);
  const wrapIn = (element: Element) => {
    const wrapper = doc.importNode(element, false);
    wrapper.append(content);
    content = wrapper;
  };
  const common = range.commonAncestorContainer;
  let element = common instanceof Element ? common : common.parentElement;
  const block = element?.closest(`[${BLOCK_ATTR}]`);
  const isInRoot = !!block && block !== root && root.contains(block);
  const isStructure = isInRoot && block.matches(STRUCTURE);
  for (; isInRoot && element && element !== block; element = element.parentElement) if (isStructure || element.hasAttribute("data-mark")) wrapIn(element);
  if (isStructure) {
    wrapIn(block);
    // Rows and cells mean nothing outside their table.
    if (block.matches("tr")) for (let around = block.parentElement; around && around !== root; around = around.parentElement) {
      wrapIn(around);
      if (around.hasAttribute(BLOCK_ATTR)) break;
    }
  }
  if (isInRoot && !block.matches("tr")) {
    const item = block.closest("li");
    const isTask = item?.parentElement?.matches("[data-task-list]");
    const list = item && !isTask && root.contains(item) && (!before || item.parentElement?.contains(before)) && coversAllOf(range, item) ? item.parentElement : null;
    for (let around: Element | null = isStructure ? block.parentElement : block; list && around; around = around === list ? null : around.parentElement) wrapIn(around);
  }
  const holder = doc.createElement("div");
  holder.append(content);
  return holder;
}

/** Table cells in the rows and the table they are in, without the cells between them that aren't among them, in a <div> of `doc`. */
export function contentOfCells(cells: readonly Element[], root: HTMLElement, doc: Document): HTMLElement {
  const holder = doc.createElement("div");
  const copies = new Map<Element, Node>([[root, holder]]);
  const copyOf = (element: Element): Node => {
    let copy = copies.get(element);
    if (!copy) {
      copy = doc.importNode(element, false);
      copies.set(element, copy);
      const isTable = element.matches(`.molat-table[${BLOCK_ATTR}]`);
      (isTable || !element.parentElement ? holder : copyOf(element.parentElement)).appendChild(copy);
    }
    return copy;
  };
  for (const cell of cells) copyOf(cell.parentElement!).appendChild(doc.importNode(cell, true));
  return holder;
}

/**
 * A selection's range without the first and last block when it holds nothing of them, as after a triple-click, which
 * selects up to the start of the next block: a copy would carry them as empty ones. Not for a cut, which removes the
 * break between the blocks and has to carry it. `breaks`: how many line
 * breaks the range is, when it holds nothing but empty lines. `before`: the first block, when it was left out.
 */
export function withoutTouchedBlocks(range: Range, root: HTMLElement): { range: Range; leftOut: readonly Element[]; before?: Element; breaks?: number } {
  const inner = range.cloneRange();
  const [first, last] = [touchedBlock(range, root, "start"), touchedBlock(range, root, "end")];
  if (first) inner.setStartAfter(first);
  if (last) inner.setEndBefore(last);
  const leftOut = [first, last].filter((block) => block !== null);
  const lines = leftOut.length === 2 ? [...inner.cloneContents().children] : [];
  if (leftOut.length === 2 && lines.every((line) => line.matches(`p[${BLOCK_ATTR}]`) && !holdsAnything(line))) return { range, leftOut, breaks: lines.length + 1 };
  if (inner.collapsed) return { range, leftOut: [] };
  if (!first) return { range: inner, leftOut };
  // Into a quote or an item from outside it: the text there, not what is around it.
  if (!first.matches("li")) {
    for (let next = first.nextElementSibling; next; next = next.querySelector(`[${BLOCK_ATTR}]:not(col)`)) {
      inner.setStartBefore(next);
      if (!next.contains(inner.endContainer)) break;
    }
  }
  return { range: inner, leftOut, before: first };
}

/** Line breaks between blocks, as content: a paste splits the line, whatever the blocks were. */
export function breaksIn(doc: Document, breaks: number): HTMLElement {
  const holder = doc.createElement("div");
  for (let count = 0; count <= breaks; count++) holder.appendChild(doc.createElement("p")).setAttribute(BLOCK_ATTR, "");
  return holder;
}

/** Whether copied content has text, or anything else a paste would bring. */
function holdsAnything(content: Element | DocumentFragment): boolean {
  return content.textContent !== "" || content.querySelector(`[${ATOM_ATTR}], [${BLOCK_ATTR}], img, br:not([${FILLER_ATTR}])`) !== null;
}

/** The outermost block at one end of a range that the range reaches into without holding anything of it, or null. */
function touchedBlock(range: Range, root: HTMLElement, side: "start" | "end"): Element | null {
  const [near, far] = side === "start" ? [range.startContainer, range.endContainer] : [range.endContainer, range.startContainer];
  const blockOf = (node: Element | null): Element | null => {
    const block = node?.closest(`[${BLOCK_ATTR}]`) ?? null;
    return block && block !== root && root.contains(block) ? block : null;
  };
  let block = blockOf(near instanceof Element ? near : near.parentElement);
  if (!block || block.contains(far)) return null;
  const held = range.cloneRange();
  held.selectNodeContents(block);
  if (side === "start") held.setStart(near, range.startOffset);
  else held.setEnd(near, range.endOffset);
  if (holdsAnything(held.cloneContents())) return null;
  // A list, quote or table is only touched too when the block is at that end of it.
  let around = blockOf(block.parentElement);
  for (; around && !around.contains(far); around = blockOf(around.parentElement)) {
    const inside: Element[] = [...around.querySelectorAll(`[${BLOCK_ATTR}]:not(col)`)].filter((child) => blockOf(child.parentElement) === around);
    if (inside.at(side === "start" ? -1 : 0) !== block) break;
    block = around;
  }
  // Without one of its cells a row is no longer whole.
  return around?.closest(".molat-table") ? null : block;
}

/** Copied content as HTML. Part of a line whose spaces HTML would collapse says that they stay, as the browser's own copy does. */
export function htmlOf(content: HTMLElement): string {
  const isPartOfLine = !content.querySelector(`[${BLOCK_ATTR}]`);
  return isPartOfLine && /^\s|\s$|\s\s/.test(content.textContent) ? `<span style="white-space: pre-wrap">${content.innerHTML}</span>` : content.innerHTML;
}

/** Whether a range inside `item` leaves out nothing of what the item says. */
function coversAllOf(range: Range, item: Element): boolean {
  const rest = range.cloneRange();
  return [
    () => (rest.selectNodeContents(item), rest.setEnd(range.startContainer, range.startOffset)),
    () => (rest.selectNodeContents(item), rest.setStart(range.endContainer, range.endOffset)),
  ].every((setRest) => {
    setRest();
    const left = rest.cloneContents();
    return left.textContent === "" && !left.querySelector(`[${ATOM_ATTR}], [${BLOCK_ATTR}][contenteditable="false"]`);
  });
}

/**
 * The plain text of copied blocks: the text of each innermost block on its own line, line breaks as
 * newlines, images as their description, then their caption. A table row is one line with a tab between its cells, which
 * spreadsheets paste as cells. Reads the DOM only (no layout), so it works on elements outside the document.
 */
export function plainTextOf(holder: HTMLElement): string {
  const innermost = [...holder.querySelectorAll(`[${BLOCK_ATTR}]:not(col)`)].filter((block) => !block.querySelector(`[${BLOCK_ATTR}]`));
  if (innermost.length === 0) return textOfLine(holder);
  let text = "";
  let row: Element | null = null;
  let cell: Element | null = null;
  innermost.forEach((block, i) => {
    const cellBefore = cell;
    const rowBefore = row;
    row = block.closest("tr");
    cell = block.closest("td, th");
    if (i > 0) text += row === null || row !== rowBefore ? "\n" : cell === cellBefore ? " " : "\t";
    const line = textOfLine(block);
    text += row === null ? line : line.replace(/[\t\n]/g, " ");
  });
  return text;
}

function textOfLine(block: Element): string {
  let line = "";
  const walker = shownNodesIn(block);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.TEXT_NODE) line += (node as Text).data;
    else if ((node as Element).tagName === "IMG") line += (node as Element).getAttribute("alt") ?? "";
    else if ((node as Element).tagName === "FIGCAPTION" && line) line += "\n";
      else if ((node as Element).tagName === "BR" && !(node as Element).hasAttribute(FILLER_ATTR)) line += "\n";
  }
  return line;
}

/** The text and elements in copied content, without what a block an app draws itself keeps in it but doesn't show. */
function shownNodesIn(content: Element): TreeWalker {
  return content.ownerDocument.createTreeWalker(content, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, (node) =>
    node.nodeType === Node.ELEMENT_NODE && (node as Element).matches("style, script, template, [hidden]") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  );
}

/** The text of copied content, block after block. */
export function shownTextOf(content: Element): string {
  let text = "";
  const walker = shownNodesIn(content);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.nodeType === Node.TEXT_NODE) text += (node as Text).data;
  return text;
}

/** How many characters a text has, spaces and line breaks aside: those differ between ways to write the same blocks as text. */
export function lettersIn(text: string): number {
  return text.replace(/\s+/g, "").length;
}

/** Takes the marking of suggestions and comments off, keeping the text it was on. */
export function removeReviewMarking(content: HTMLElement): void {
  for (const mark of content.querySelectorAll(REVIEW_MARKS)) mark.replaceWith(...mark.childNodes);
  // An empty block that keeps the former place of a moved one is no content, nor is what holds nothing else.
  for (const spot of content.querySelectorAll(`[${SUGGESTED_CHANGE_ATTR}="moved"]`)) {
    if (spot.textContent !== "") continue;
    let gone: Element = spot;
    while (gone.parentElement && gone.parentElement !== content && gone.parentElement.childNodes.length === 1) gone = gone.parentElement;
    gone.remove();
  }
  for (const block of content.querySelectorAll<HTMLElement>(`[${SUGGESTED_CHANGE_ATTR}]`)) unmarkSuggestedBlock(block);
  content.normalize();
}

/** Makes links and image addresses absolute, as the browser's own copy does, so they work where they are pasted. */
export function resolveAddresses(content: HTMLElement, base: string): void {
  for (const [selector, name] of [["a[href]", "href"], ["img[src], video[src], audio[src]", "src"]] as const) {
    for (const element of content.querySelectorAll(selector)) {
      const url = URL.parse(element.getAttribute(name)!, base);
      if (url) element.setAttribute(name, url.href);
    }
  }
}
