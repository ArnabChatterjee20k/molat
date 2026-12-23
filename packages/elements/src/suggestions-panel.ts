import { findBlock, type Doc, type EditorController, type Suggestion } from "@molat/engine";
import { blockTypeName, textPreview, type AuthorNames } from "@molat/view";
import { matchesShortcut } from "@ui-sdk/core";
import { appendBlockChanges } from "./suggestion-changes.ts";
import { define, EditorElement, setMarkup } from "./editor-element.ts";
import { escapeHtml } from "./formatting.ts";
import { authorNamesOf, focusText } from "./shown-views.ts";
import { authorLabel, changeOf, groupedByBlock, isSameAuthor, kindLabel, shortened, startOf, suggestionsIn, type PendingSuggestion } from "./suggestion-reading.ts";
import { isReadOnly, runEdit } from "./read-only.ts";

/** One block's suggestions as they are listed. */
interface ListedBlock {
  readonly element: HTMLElement;
  readonly html: string;
  /** What the element was drawn from; see `sourcesOf`. */
  readonly sources: readonly unknown[];
}

/** The most characters of a block's text shown as its heading. */
const BLOCK_HEADING_LENGTH = 48;

/** The most kinds listed: an agent can make up any number of them. The rest are counted. */
const MAX_LISTED_KINDS = 20;

/**
 * `<molat-suggestions-panel>`: every suggestion in the document, in order, grouped by the block it
 * starts in with a count for each block. A suggestion that only adds, removes or changes blocks is
 * listed too, in words. "Accept all" and "Reject all" (and the same for each
 * author) resolve what they cover in one transaction, so one undo takes it back. Pressing a
 * suggestion puts the caret at its start. The text's undo and redo keys work in the panel too, and the focus stays in it. Set `kinds` to show each suggestion's kind, and to accept or
 * reject every suggestion of a kind at once.
 */
export class MolatSuggestionsPanel extends EditorElement {
  protected static override readonly earlyProperties: readonly string[] = ["controller", "kinds"];

  #kinds: ReadonlyMap<string, string> | null = null;
  /** The suggestions the list was last drawn from. */
  #drawnFrom: unknown = null;
  /** Whether the list was drawn with its buttons disabled. */
  #isDrawnReadOnly = false;
  /** What the list's authors were named with. */
  #names: AuthorNames | null = null;
  /** The document last looked at. */
  #seenDoc: unknown = null;
  /** The blocks listed, by id: only those an edit changed are drawn again, so typing stays fast in a long list (#728). */
  #listed = new Map<string, ListedBlock>();
  /** Whether a press on one of the list's buttons is resolving suggestions right now. */
  #isResolving = false;
  /** The button that last resolved something from the keyboard (see `keyOf`): where the focus goes when an undo in the panel brings it back. */
  #resolvedWith: string | null = null;
  #list!: HTMLElement;

  /**
   * The kind of each suggestion that has one, by suggestion id (the `kind` of `@molat/backend`'s suggestion
   * details). Set it again after it changes, even when it is the same map. Without it nothing is grouped by kind.
   */
  get kinds(): ReadonlyMap<string, string> | null {
    return this.#kinds;
  }

  set kinds(kinds: ReadonlyMap<string, string> | null) {
    this.#kinds = kinds;
    this.#drawnFrom = null;
    this.#seenDoc = null;
    if (this.controller && this.isConnected) this.update(this.controller);
  }

  /** What a suggestion's kind is shown and grouped as, or null when it has none. */
  #kindOf(suggestion: PendingSuggestion): string | null {
    return kindLabel(this.#kinds?.get(suggestion.id));
  }

  protected build(): void {
    setMarkup(this, `
      <section class="molat-suggestions-panel" tabindex="-1" aria-label="${escapeHtml(this.getAttribute("aria-label") ?? "Suggestions")}">
        <div class="molat-suggestions-list"></div>
      </section>
    `);
    this.#list = this.querySelector(".molat-suggestions-list")!;
    this.querySelector<HTMLElement>(".molat-suggestions-panel")!.addEventListener("keydown", (event) => this.#onHistoryKey(event));
    // Pressing a button with a pointer keeps focus, and so the caret, in the text.
    this.#list.addEventListener("mousedown", (event) => {
      if ((event.target as Element).closest("button")) event.preventDefault();
    });
    this.#list.addEventListener("click", (event) => this.#onClick(event));
    // Focus moves on to the next suggestion after a press, so a key held down must not press that one too.
    this.#list.addEventListener("keydown", (event) => {
      if (event.repeat && event.key === "Enter" && (event.target as Element).closest("button")) event.preventDefault();
    });
  }

  protected update(controller: EditorController): void {
    // Selection moves don't change the list, and neither does typing in a block without suggestions.
    const readOnly = isReadOnly(controller);
    const names = authorNamesOf(controller);
    if (this.#seenDoc === controller.doc && this.#isDrawnReadOnly === readOnly && this.#names === names) return;
    this.#seenDoc = controller.doc;
    if (this.#isDrawnReadOnly !== readOnly || this.#names !== names) {
      // Every row is drawn again, with its buttons disabled or enabled and the names known now.
      this.#isDrawnReadOnly = readOnly;
      this.#names = names;
      this.#drawnFrom = null;
      this.#listed.clear();
    }
    const suggestions = suggestionsIn(controller.doc);
    if (this.#drawnFrom === suggestions) return;
    this.#drawnFrom = suggestions;
    this.#draw(controller, suggestions);
  }

  protected override release(): void {
    this.#drawnFrom = null;
    this.#seenDoc = null;
    this.#listed.clear();
    this.#list?.replaceChildren();
  }

  #draw(controller: EditorController, suggestions: readonly PendingSuggestion[]): void {
    const { doc } = controller;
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
      if (this.#isDrawnReadOnly) element.setAttribute("disabled", "");
      return element;
    };

    const header = make("div", "molat-suggestions-header");
    header.append(make("h2", "molat-suggestions-title", `Suggestions (${suggestions.length})`));
    if (suggestions.length === 0) {
      this.#listed.clear();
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
    for (const entry of authors) {
      const row = make("li", "molat-suggestions-author-row");
      row.setAttribute("data-author", authorKey(entry.author));
      row.append(make("span", "molat-suggestions-author-name", `${authorLabel(entry.author, this.#names)} (${entry.count})`), button("Accept", "accept-author", { "aria-label": `Accept all from ${authorLabel(entry.author, this.#names)}` }), button("Reject", "reject-author", { "aria-label": `Reject all from ${authorLabel(entry.author, this.#names)}` }));
      byAuthor.append(row);
    }

    // One row per kind, in the order the kinds first appear in the document.
    const kinds = new Map<string, number>();
    for (const suggestion of suggestions) {
      const kind = this.#kindOf(suggestion);
      if (kind) kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
    }
    const byKind = make("ul", "molat-suggestions-kinds");
    byKind.setAttribute("aria-label", "By kind");
    for (const [kind, count] of [...kinds].slice(0, MAX_LISTED_KINDS)) {
      const row = make("li", "molat-suggestions-kind-row");
      row.setAttribute("data-kind", kind);
      row.append(make("span", "molat-suggestions-kind-name", `${kind} (${count})`), button("Accept", "accept-kind", { "aria-label": `Accept all ${kind} suggestions` }), button("Reject", "reject-kind", { "aria-label": `Reject all ${kind} suggestions` }));
      byKind.append(row);
    }
    const more = kinds.size - MAX_LISTED_KINDS;
    if (more > 0) byKind.append(make("li", "molat-suggestions-more-kinds", `${more} more ${more === 1 ? "kind" : "kinds"}`));

    const drawBlock = (blockId: string, group: readonly PendingSuggestion[]): HTMLElement => {
      const item = make("li", "molat-suggestions-block");
      item.setAttribute("data-block", blockId);
      const heading = make("h3", "molat-suggestions-block-heading", headingOf(doc, blockId));
      heading.append(make("span", "molat-suggestions-count", String(group.length)));
      const rows = make("ul", "molat-suggestions-items");
      for (const suggestion of group) {
        const row = make("li", "molat-suggestions-item");
        row.setAttribute("data-suggestion", suggestion.id);
        const { inserted, deleted } = changeOf(doc, suggestion);
        const show = make("button", "molat-suggestions-show", "");
        show.setAttribute("type", "button");
        show.setAttribute("data-action", "show");
        show.append(make("span", "molat-suggestions-by", authorLabel(suggestion.author, this.#names)));
        const kind = this.#kindOf(suggestion);
        if (kind) show.append(make("span", "molat-suggestions-kind", kind));
        if (deleted) show.append(make("del", "molat-suggestion-deleted", shortened(deleted, 80)));
        if (inserted) show.append(make("ins", "molat-suggestion-inserted", shortened(inserted, 80)));
        appendBlockChanges(show, controller, suggestion);
        row.append(show, button("Accept", "accept"), button("Reject", "reject"));
        rows.append(row);
      }
      item.append(heading, rows);
      return item;
    };
    const listed = new Map<string, ListedBlock>();
    for (const group of groupedByBlock(suggestions)) {
      const last = this.#listed.get(group.blockId);
      const sources = [...sourcesOf(doc, group.blockId, group.suggestions), ...group.suggestions.map((suggestion) => this.#kindOf(suggestion))];
      let element = last?.element;
      let html = last?.html;
      if (!last || !isSameList(last.sources, sources)) {
        const drawn = drawBlock(group.blockId, group.suggestions);
        // An edit that changes nothing shown keeps the element.
        if (drawn.outerHTML !== html) {
          element = drawn;
          html = drawn.outerHTML;
        }
      }
      listed.set(group.blockId, { element: element!, html: html!, sources });
    }
    this.#listed = listed;
    this.#show(kinds.size > 0 ? [header, byAuthor, make("h3", "molat-suggestions-kinds-heading", "By kind"), byKind] : [header, byAuthor], [...listed.values()].map((block) => block.element));
  }

  /**
   * Puts the parts above the blocks, and the blocks, in place. What is unchanged stays as it is. A
   * button that had the keyboard's focus keeps it; when its row is gone, focus goes to the next row.
   */
  #show(parts: readonly HTMLElement[], blocks: readonly HTMLElement[] = []): void {
    const list = this.#list;
    const active = this.ownerDocument.activeElement;
    const focused = active instanceof HTMLElement && list.contains(active) && active.matches("button[data-action]") ? active : null;
    const buttonsBefore = focused ? [...list.querySelectorAll<HTMLElement>("button[data-action]")] : [];
    const keysBefore = buttonsBefore.map(keyOf);

    const kept = [...list.children] as HTMLElement[];
    const shown = parts.map((part, index) => (kept[index]?.outerHTML === part.outerHTML ? kept[index] : part));
    if (blocks.length > 0) {
      const isList = (element: HTMLElement | undefined) => element?.classList.contains("molat-suggestions-blocks");
      const blockList = kept.find(isList) ?? this.ownerDocument.createElement("ol");
      blockList.className = "molat-suggestions-blocks";
      placeChildren(blockList, blocks);
      shown.push(blockList);
    }
    placeChildren(list, shown);
    if (focused && this.ownerDocument.activeElement !== focused) this.#moveFocus(focused, buttonsBefore, keysBefore);
  }

  /** Focuses the button that took the place of `focused`: itself drawn again, else its like in the next row, else in the one before, else the panel. */
  #moveFocus(focused: HTMLElement, before: readonly HTMLElement[], keys: readonly string[]): void {
    const now = new Map([...this.#list.querySelectorAll<HTMLElement>("button[data-action]:not([disabled])")].map((button) => [keyOf(button), button]));
    const at = before.indexOf(focused);
    // When someone else resolved the suggestions, the next press must not resolve others unasked.
    const action = this.#isResolving || !focused.closest("[data-suggestion], [data-author], [data-kind]") ? focused.getAttribute("data-action") : "show";
    const inOrder = [...before.keys()].slice(at + 1).concat([...before.keys()].slice(0, at).reverse());
    let next = now.get(keys[at]!);
    for (const index of inOrder) {
      if (next) break;
      if (before[index]!.getAttribute("data-action") === action) next = now.get(keys[index]!);
    }
    (next ?? this.querySelector<HTMLElement>(".molat-suggestions-panel"))?.focus();
  }

  /** Undo and redo from the panel, so what was just accepted from the keyboard can be taken back without leaving the list. */
  #onHistoryKey(event: KeyboardEvent): void {
    const controller = this.controller;
    const command = historyCommandOf(event);
    // A field an app puts in the panel keeps its own undo.
    if (!controller || !command || event.defaultPrevented || (event.target as Element).matches("input, textarea, [contenteditable]")) return;
    event.preventDefault();
    const pressed = () => [...this.#list.querySelectorAll<HTMLElement>("button[data-action]:not([disabled])")].find((button) => keyOf(button) === this.#resolvedWith);
    const wasListed = pressed() !== undefined;
    this.#isResolving = true;
    try {
      if (!runEdit(controller, command).ok || command === "redo") return;
    } finally {
      this.#isResolving = false;
    }
    // Only what this undo brought back: after an undo of something else, Enter must not press another button than before.
    const back = wasListed ? undefined : pressed();
    const isInList = this.#list.contains(this.ownerDocument.activeElement);
    (back ?? (isInList ? null : this.#list.querySelector<HTMLElement>("button[data-action]:not([disabled])")))?.focus();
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
    else if (action === "accept-kind" || action === "reject-kind") {
      const kind = button.closest("[data-kind]")?.getAttribute("data-kind");
      ids = suggestions.filter((suggestion) => this.#kindOf(suggestion) === kind).map((suggestion) => suggestion.id);
    } else {
      const row = button.closest("[data-author]");
      const author = row?.getAttribute("data-author");
      ids = suggestions.filter((suggestion) => authorKey(suggestion.author) === author).map((suggestion) => suggestion.id);
    }
    if (ids.length === 0) return;
    this.#resolvedWith = button === this.ownerDocument.activeElement ? keyOf(button) : null;
    this.#isResolving = true;
    try {
      runEdit(controller, action.startsWith("accept") ? "acceptSuggestions" : "rejectSuggestions", { suggestions: ids });
    } finally {
      this.#isResolving = false;
    }
  }
}

/** The start of a block's text (with that of the blocks in it), or what kind of block it is when it has none. */
function headingOf(doc: Doc, blockId: string): string {
  const block = findBlock(doc, blockId);
  const text = block ? textPreview(block, BLOCK_HEADING_LENGTH).replace(/\s+/g, " ") : "";
  return text || (block && !block.content ? blockTypeName(block.type, block.attrs) : "(empty block)");
}

/**
 * Everything a listed block shows is read from: its suggestions and the blocks they touch. A block is
 * a new object whenever anything in it changes, so the same sources draw the same rows.
 */
function sourcesOf(doc: Doc, blockId: string, suggestions: readonly PendingSuggestion[]): unknown[] {
  const sources: unknown[] = [findBlock(doc, blockId)];
  for (const { id, insertions, deletions, blocks } of suggestions) {
    sources.push(id);
    for (const part of [...insertions, ...deletions, ...blocks]) sources.push(findBlock(doc, part.blockId));
  }
  return sources;
}

/** What this key does in the text, when that is undo or redo: the keys `defaultKeymap` in @molat/view has for them. */
function historyCommandOf(event: KeyboardEvent): "undo" | "redo" | null {
  if (matchesShortcut(event, "mod+z")) return "undo";
  return matchesShortcut(event, "mod+shift+z") || matchesShortcut(event, "mod+y") ? "redo" : null;
}

function isSameList(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/** Makes `children` the element's children, touching only those that come, go or move. */
function placeChildren(parent: HTMLElement, children: readonly HTMLElement[]): void {
  const staying = new Set<Element>(children);
  for (const child of [...parent.children]) if (!staying.has(child)) child.remove();
  let at = parent.firstElementChild;
  for (const child of children) {
    if (child === at) at = at.nextElementSibling;
    else parent.insertBefore(child, at);
  }
}

/** Names an author the same way wherever their row is. */
function authorKey(author: Suggestion["author"]): string {
  return author ? JSON.stringify([author.kind, author.id]) : "";
}

/** What a button does and to which suggestion, author or kind: the same in a redrawn list. */
function keyOf(button: Element): string {
  const row = button.closest("[data-suggestion], [data-author], [data-kind]");
  return `${button.getAttribute("data-action")}|${row?.getAttribute("data-suggestion") ?? ""}|${row?.getAttribute("data-author") ?? ""}|${row?.getAttribute("data-kind") ?? ""}`;
}

define("molat-suggestions-panel", MolatSuggestionsPanel);

declare global {
  interface HTMLElementTagNameMap {
    "molat-suggestions-panel": MolatSuggestionsPanel;
  }
}
