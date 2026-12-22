import { findBlock, type Doc, type EditorController, type Suggestion } from "@molat/engine";
import { blockTypeName, textPreview } from "@molat/view";
import { appendBlockChanges } from "./suggestion-changes.ts";
import { define, EditorElement, setMarkup } from "./editor-element.ts";
import { escapeHtml } from "./formatting.ts";
import { focusText } from "./shown-views.ts";
import { authorLabel, changeOf, groupedByBlock, isSameAuthor, shortened, startOf, suggestionsIn, type PendingSuggestion } from "./suggestion-reading.ts";

/** The most characters of a block's text shown as its heading. */
const BLOCK_HEADING_LENGTH = 48;

/**
 * `<molat-suggestions-panel>`: every suggestion in the document, in order, grouped by the block it
 * starts in with a count for each block. A suggestion that only adds, removes or changes blocks is
 * listed too, in words. "Accept all" and "Reject all" (and the same for each
 * author) resolve what they cover in one transaction, so one undo takes it back. Pressing a
 * suggestion puts the caret at its start.
 */
export class MolatSuggestionsPanel extends EditorElement {
  /** The suggestions the list was last drawn from. */
  #drawnFrom: unknown = null;
  /** The document last looked at. */
  #seenDoc: unknown = null;
  /** The markup the list was last drawn with. */
  #drawnHtml = "";
  #list!: HTMLElement;

  protected build(): void {
    setMarkup(this, `
      <section class="molat-suggestions-panel" aria-label="${escapeHtml(this.getAttribute("aria-label") ?? "Suggestions")}">
        <div class="molat-suggestions-list"></div>
      </section>
    `);
    this.#list = this.querySelector(".molat-suggestions-list")!;
    // Pressing a button with a pointer keeps focus, and so the caret, in the text.
    this.#list.addEventListener("mousedown", (event) => {
      if ((event.target as Element).closest("button")) event.preventDefault();
    });
    this.#list.addEventListener("click", (event) => this.#onClick(event));
  }

  protected update(controller: EditorController): void {
    // Selection moves don't change the list, and neither does typing in a block without suggestions.
    if (this.#seenDoc === controller.doc) return;
    this.#seenDoc = controller.doc;
    const suggestions = suggestionsIn(controller.doc);
    if (this.#drawnFrom === suggestions) return;
    this.#drawnFrom = suggestions;
    this.#draw(controller.doc, suggestions);
  }

  protected override release(): void {
    this.#drawnFrom = null;
    this.#seenDoc = null;
    this.#drawnHtml = "";
    this.#list?.replaceChildren();
  }

  #draw(doc: Doc, suggestions: readonly PendingSuggestion[]): void {
    const owner = this.ownerDocument;
    const make = (tag: string, className: string, text?: string): HTMLElement => {
      const element = owner.createElement(tag);
      if (className) element.className = className;
      if (text !== undefined) element.textContent = text;
      return element;
    };
    const button = (label: string, action: string, extra: Record<string, string> = {}): HTMLElement => {
      const element = make("button", "molat-button molat-suggestions-action", label);
      element.setAttribute("type", "button");
      element.setAttribute("data-action", action);
      for (const [name, value] of Object.entries(extra)) element.setAttribute(name, value);
      return element;
    };

    const header = make("div", "molat-suggestions-header");
    header.append(make("h2", "molat-suggestions-title", `Suggestions (${suggestions.length})`));
    if (suggestions.length === 0) {
      this.#show([header, make("p", "molat-suggestions-empty", "No suggestions.")]);
      return;
    }
    const everyone = make("div", "molat-suggestions-bulk");
    everyone.append(button("Accept all", "accept-all"), button("Reject all", "reject-all"));
    header.append(everyone);

    // One row per author, with how many suggestions they made.
    const authors: { author: Suggestion["author"]; count: number }[] = [];
    for (const suggestion of suggestions) {
      const known = authors.find((entry) => isSameAuthor(entry.author, suggestion.author));
      if (known) known.count++;
      else authors.push({ author: suggestion.author, count: 1 });
    }
    const byAuthor = make("ul", "molat-suggestions-authors");
    for (const [index, entry] of authors.entries()) {
      const row = make("li", "molat-suggestions-author-row");
      row.setAttribute("data-author", String(index));
      row.append(make("span", "molat-suggestions-author-name", `${authorLabel(entry.author)} (${entry.count})`), button("Accept", "accept-author", { "aria-label": `Accept all from ${authorLabel(entry.author)}` }), button("Reject", "reject-author", { "aria-label": `Reject all from ${authorLabel(entry.author)}` }));
      byAuthor.append(row);
    }

    const blocks = make("ol", "molat-suggestions-blocks");
    for (const group of groupedByBlock(suggestions)) {
      const item = make("li", "molat-suggestions-block");
      item.setAttribute("data-block", group.blockId);
      const heading = make("h3", "molat-suggestions-block-heading", headingOf(doc, group.blockId));
      heading.append(make("span", "molat-suggestions-count", String(group.suggestions.length)));
      const rows = make("ul", "molat-suggestions-items");
      for (const suggestion of group.suggestions) {
        const row = make("li", "molat-suggestions-item");
        row.setAttribute("data-suggestion", suggestion.id);
        const { inserted, deleted } = changeOf(doc, suggestion);
        const show = make("button", "molat-suggestions-show", "");
        show.setAttribute("type", "button");
        show.setAttribute("data-action", "show");
        show.append(make("span", "molat-suggestions-by", authorLabel(suggestion.author)));
        if (deleted) show.append(make("del", "molat-suggestion-deleted", shortened(deleted, 80)));
        if (inserted) show.append(make("ins", "molat-suggestion-inserted", shortened(inserted, 80)));
        appendBlockChanges(show, doc, suggestion);
        row.append(show, button("Accept", "accept"), button("Reject", "reject"));
        rows.append(row);
      }
      item.append(heading, rows);
      blocks.append(item);
    }
    this.#show([header, byAuthor, blocks]);
  }

  /**
   * Puts a freshly drawn list in place. An unchanged list is left as it is, and a button that had the
   * keyboard's focus keeps it (the same button in its new row) when an edit elsewhere redraws the list.
   */
  #show(parts: readonly HTMLElement[]): void {
    const list = this.#list;
    const html = parts.map((part) => part.outerHTML).join("");
    if (html === this.#drawnHtml) return;
    this.#drawnHtml = html;
    const active = this.ownerDocument.activeElement;
    const focused = active instanceof HTMLElement && list.contains(active) && active.matches("button[data-action]") ? active : null;
    list.replaceChildren(...parts);
    if (focused) sameButtonIn(list, focused)?.focus();
  }

  #onClick(event: Event): void {
    const controller = this.controller;
    const button = (event.target as Element).closest?.("button[data-action]");
    if (!controller || !button) return;
    const action = button.getAttribute("data-action")!;
    const suggestions = suggestionsIn(controller.doc);
    const idOfRow = button.closest("[data-suggestion]")?.getAttribute("data-suggestion");
    if (action === "show") {
      const suggestion = suggestions.find((candidate) => candidate.id === idOfRow);
      if (!suggestion) return;
      controller.apply({ ops: [], actor: controller.actor, selectionAfter: startOf(suggestion, controller.doc), addToHistory: false });
      focusText(controller);
      return;
    }
    let ids: string[];
    if (action === "accept" || action === "reject") ids = idOfRow ? [idOfRow] : [];
    else if (action === "accept-all" || action === "reject-all") ids = suggestions.map((suggestion) => suggestion.id);
    else {
      const row = button.closest("[data-author]");
      const authors: Suggestion["author"][] = [];
      for (const suggestion of suggestions) if (!authors.some((author) => isSameAuthor(author, suggestion.author))) authors.push(suggestion.author);
      const author = authors[Number(row?.getAttribute("data-author"))];
      ids = suggestions.filter((suggestion) => isSameAuthor(suggestion.author, author ?? null)).map((suggestion) => suggestion.id);
    }
    if (ids.length === 0) return;
    controller.run(action.startsWith("accept") ? "acceptSuggestions" : "rejectSuggestions", { suggestions: ids });
  }
}

/** The start of a block's text (with that of the blocks in it), or what kind of block it is when it has none. */
function headingOf(doc: Doc, blockId: string): string {
  const block = findBlock(doc, blockId);
  const text = block ? textPreview(block, BLOCK_HEADING_LENGTH).replace(/\s+/g, " ") : "";
  return text || (block && !block.content ? blockTypeName(block.type, block.attrs) : "(empty block)");
}

/** The same button in a redrawn list: same action, in the row of the same suggestion or author. */
function sameButtonIn(list: HTMLElement, button: HTMLElement): HTMLElement | null {
  const rowOf = (element: Element) => element.closest("[data-suggestion], [data-author]");
  const keyOf = (element: Element) => {
    const row = rowOf(element);
    return `${element.getAttribute("data-action")}|${row?.getAttribute("data-suggestion") ?? ""}|${row?.getAttribute("data-author") ?? ""}`;
  };
  const key = keyOf(button);
  return [...list.querySelectorAll<HTMLElement>("button[data-action]")].find((candidate) => keyOf(candidate) === key) ?? null;
}

define("molat-suggestions-panel", MolatSuggestionsPanel);

declare global {
  interface HTMLElementTagNameMap {
    "molat-suggestions-panel": MolatSuggestionsPanel;
  }
}
