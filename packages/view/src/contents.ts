// A table of contents: the document's headings as a list, each of which leads to its heading. The view fills the lists in
// after every change, since they follow blocks other than their own.
import { contentsDepth, contentsReader, maxWrittenContentsEntries, TABLE_OF_CONTENTS, type Block, type BlockId, type ContentsEntry } from "@molat/engine";
import type { BlockRenderer } from "./render.ts";

const LIST_CLASS = "molat-contents";
const ENTRY_CLASS = "molat-contents-entry";
/** On an entry: the id of the heading it leads to. */
const HEADING_ATTR = "data-heading-id";

/** Draws a table of contents without its lines: a ContentsLists fills them in. */
export const renderContents: BlockRenderer = (block, document) => {
  const dom = document.createElement("nav");
  dom.className = LIST_CLASS;
  dom.contentEditable = "false";
  // The type and attrs are how a copy of it is read back; the lines in it are not its content.
  dom.dataset.type = TABLE_OF_CONTENTS;
  dom.dataset.rendition = "";
  dom.setAttribute("aria-label", "Table of contents");
  const update = (shown: Block): boolean => {
    dom.dataset.depth = String(contentsDepth(shown.attrs));
    if (shown.attrs && Object.keys(shown.attrs).length > 0) dom.dataset.attrs = JSON.stringify(shown.attrs);
    else delete dom.dataset.attrs;
    return true;
  };
  update(block);
  return { dom, update };
};

/** The tables of contents drawn in `root`, kept showing the headings as they are. */
export class ContentsLists {
  /** Live, so a document without one costs nothing. */
  readonly #lists: HTMLCollectionOf<Element>;
  readonly #goTo: ((heading: BlockId) => void) | undefined;
  readonly #leave: (() => void) | undefined;
  readonly #listening = new WeakSet<Element>();

  /** With `goTo`, the lines can be clicked and used with the keyboard; `leave` gives the focus back to the text. */
  constructor(root: Element, goTo?: (heading: BlockId) => void, leave?: () => void) {
    this.#lists = root.getElementsByClassName(LIST_CLASS);
    this.#goTo = goTo;
    this.#leave = leave;
  }

  update(blocks: readonly Block[]): void {
    if (this.#lists.length === 0) return;
    const entriesOf = contentsReader(blocks);
    let left = maxWrittenContentsEntries;
    for (const list of this.#lists) {
      const entries = entriesOf({ depth: Number((list as HTMLElement).dataset.depth) }).slice(0, left);
      left -= entries.length;
      this.#show(list as HTMLElement, entries);
    }
  }

  /** Changes only the lines that differ, so the focus stays on a line while others edit. */
  #show(nav: HTMLElement, entries: readonly ContentsEntry[]): void {
    const document = nav.ownerDocument;
    if (entries.length === 0) {
      if (nav.firstElementChild?.tagName === "P") return;
      const empty = document.createElement("p");
      empty.textContent = "The headings of this document will be listed here.";
      nav.replaceChildren(empty);
      return;
    }
    let ul = nav.firstElementChild;
    if (ul?.tagName !== "UL") {
      ul = document.createElement("ul");
      nav.replaceChildren(ul);
      if (this.#goTo) this.#listen(nav);
    }
    while (ul.children.length > entries.length) ul.lastElementChild!.remove();
    entries.forEach(({ id, text, indent }, i) => {
      let line = ul.children[i] as HTMLElement | undefined;
      if (!line) {
        line = document.createElement("li");
        const link = document.createElement("a");
        link.className = ENTRY_CLASS;
        // Not an href: a copy would take the page's address along, and the address bar would change.
        if (this.#goTo) {
          link.setAttribute("role", "link");
          link.tabIndex = i === 0 ? 0 : -1;
        }
        line.append(link);
        ul.append(line);
      }
      const link = line.firstElementChild!;
      if (link.textContent !== text) link.textContent = text;
      if (link.getAttribute(HEADING_ATTR) !== id) link.setAttribute(HEADING_ATTR, id);
      const inset = String(indent);
      if (line.style.getPropertyValue("--molat-contents-indent") !== inset) line.style.setProperty("--molat-contents-indent", inset);
    });
    // The line Tab goes to may have been one of those removed.
    if (this.#goTo && !ul.querySelector('[tabindex="0"]')) (ul.firstElementChild!.firstElementChild as HTMLElement).tabIndex = 0;
  }

  /** The list is one stop for Tab; arrows move in it. */
  #listen(nav: HTMLElement): void {
    if (this.#listening.has(nav)) return;
    this.#listening.add(nav);
    nav.addEventListener("click", (event) => this.#follow(event));
    nav.addEventListener("focusin", ({ target }) => {
      for (const link of nav.querySelectorAll<HTMLElement>('[tabindex="0"]')) link.tabIndex = -1;
      (target as HTMLElement).tabIndex = 0;
    });
    nav.addEventListener("keydown", (event) => {
      const links = [...nav.querySelectorAll<HTMLElement>(`.${ENTRY_CLASS}`)];
      const at = links.indexOf(event.target as HTMLElement);
      if (at === -1 || event.ctrlKey || event.metaKey || event.altKey) return;
      // Keys here are about the list, not the text the editor would type them into.
      event.stopPropagation();
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: links.length - 1 }[event.key];
      if (to !== undefined) links[Math.max(0, Math.min(to, links.length - 1))]!.focus();
      else if (event.key === "Enter" || event.key === " ") this.#follow(event);
      else if (event.key === "Escape") this.#leave?.();
      else return;
      event.preventDefault();
    });
  }

  #follow(event: Event): void {
    const id = contentsEntryAt(event.target)?.getAttribute(HEADING_ATTR);
    if (id == null) return;
    event.preventDefault();
    this.#goTo?.(id);
  }
}

/** The line of a table of contents an event was on, or null. */
export function contentsEntryAt(target: EventTarget | null): Element | null {
  return (target as Element | null)?.closest?.(`.${ENTRY_CLASS}`) ?? null;
}
