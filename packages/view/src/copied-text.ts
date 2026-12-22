// What a copy, cut or drag puts on the clipboard: the text and its own formatting, without how the view
// shows what is pending on it (suggestions and comments).
import { COMMENT_MARK, DELETION_MARK, INSERTION_MARK } from "@molat/engine";
import { BLOCK_ATTR } from "./render.ts";
import { SUGGESTED_CHANGE_ATTR, unmarkSuggestedBlock } from "./suggested-blocks.ts";

const REVIEW_MARKS = [COMMENT_MARK, INSERTION_MARK, DELETION_MARK].map((type) => `[data-mark="${type}"]`).join(", ");
/** Blocks that say what a part of their text or children is, as the browser's own copy keeps them. */
const STRUCTURE = "h1, h2, h3, h4, h5, h6, pre, ul, ol, tr, .molat-table";

/**
 * The content of a range inside `root`, in a <div> of `doc`. Marks around the whole range are kept, and
 * so is a heading, code block, list or table the range is inside of.
 */
export function contentOf(range: Range, root: HTMLElement, doc: Document): HTMLElement {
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
  const holder = doc.createElement("div");
  holder.append(content);
  return holder;
}

/** Whether any of a range inside `root` is shown as suggested or commented on. */
export function isUnderReview(range: Range, root: HTMLElement): boolean {
  for (const marked of root.querySelectorAll(`${REVIEW_MARKS}, [${SUGGESTED_CHANGE_ATTR}]`)) if (range.intersectsNode(marked)) return true;
  return false;
}

/** Takes the marking of suggestions and comments off, keeping the text it was on. Returns whether empty blocks that only kept a moved block's former place went with it. */
export function removeReviewMarking(content: HTMLElement): boolean {
  for (const mark of content.querySelectorAll(REVIEW_MARKS)) mark.replaceWith(...mark.childNodes);
  // An empty block that keeps the former place of a moved one is no content, nor is what holds nothing else.
  let hasLeftOut = false;
  for (const spot of content.querySelectorAll(`[${SUGGESTED_CHANGE_ATTR}="moved"]`)) {
    if (spot.textContent !== "") continue;
    let gone: Element = spot;
    while (gone.parentElement && gone.parentElement !== content && gone.parentElement.childNodes.length === 1) gone = gone.parentElement;
    gone.remove();
    hasLeftOut = true;
  }
  for (const block of content.querySelectorAll<HTMLElement>(`[${SUGGESTED_CHANGE_ATTR}]`)) unmarkSuggestedBlock(block);
  content.normalize();
  return hasLeftOut;
}

/** Makes links and image addresses absolute, as the browser's own copy does, so they work where they are pasted. */
export function resolveAddresses(content: HTMLElement, base: string): void {
  for (const [selector, name] of [["a[href]", "href"], ["img[src]", "src"]] as const) {
    for (const element of content.querySelectorAll(selector)) {
      const url = URL.parse(element.getAttribute(name)!, base);
      if (url) element.setAttribute(name, url.href);
    }
  }
}
