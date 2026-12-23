import { contentText, findBlock, findText, mapPoint, MAX_FIND_LENGTH, type Block, type Doc, type EditorChange, type EditorController, type Point, type Selection, type TextRange } from "@molat/engine";
import "@ui-sdk/web/button";
import "@ui-sdk/web/input";
import "@ui-sdk/web/toggle";
import "@ui-sdk/web/tooltip";
import { matchesShortcut } from "@ui-sdk/core";
import { selectionStart } from "./doc-reading.ts";
import { define, EditorElement, FIND_BAR_CHANGE_EVENT, setMarkup, uniqueId } from "./editor-element.ts";
import { stepOf } from "./find-shortcuts.ts";
import { connectTooltip, findShortcuts, keyshortcutsAttribute, tooltipHtml, withTooltip, type Hint } from "./formatting.ts";
import { icons } from "./icons.ts";
import { isReadOnly, runEdit } from "./read-only.ts";
import { focusText, shownView } from "./shown-views.ts";

/** The least time between two searches while the document keeps changing, in ms. Marks in a changed block don't wait for it. */
const SEARCH_INTERVAL = 150;
/** Searching a long document again takes at most one part in this many of the time. */
const SEARCH_SHARE = 10;

/** The longest selection that opening the bar takes as the text to find. */
const MAX_PREFILL_LENGTH = 200;

/** How many matches Replace all replaces in one go: more would hold up the page for many seconds in a shared document. */
const MAX_REPLACED_AT_ONCE = 10_000;

const messages = {
  tooMany: "Too many to replace at once in one paragraph. Replace them one by one.",
  refused: "Couldn't replace this here.",
};

const hints: Record<string, Hint> = {
  replace: { label: "Show replace", shortcut: findShortcuts.replace },
  previous: { label: "Previous match", shortcut: findShortcuts.previous },
  next: { label: "Next match", shortcut: findShortcuts.next },
  matchCase: { label: "Match case" },
  wholeWord: { label: "Whole word" },
  close: { label: "Close", shortcut: "escape" },
};

type Toggle = HTMLElement & { pressed: boolean };
type Button = HTMLElement & { disabled: boolean };

/**
 * `<molat-find-bar>`: finds and replaces text in the document, also in the parts of a long one that aren't drawn yet,
 * which the browser's own find misses. Put it right before its `<molat-editor>` and give both the same controller:
 * Mod+F in the text then opens it above the text, Mod+Alt+F opens it with the replace field, and the toolbar shows a
 * Find button. It stays in sight while the page scrolls. Replacing is hidden while the text is read-only.
 */
export class MolatFindBar extends EditorElement {
  #matches: readonly TextRange[] = [];
  /** The match stepped to, as its place in `#matches`; -1 when there are none. */
  #current = -1;
  /** Where the current match is looked for: the first one at or after this point, else the document's first. */
  #from: Point | null = null;
  /** Set while the document changed since it was last searched. */
  #searchTimer: ReturnType<typeof setTimeout> | undefined;
  /** How long the last search took, in ms. */
  #searchTime = 0;
  /** The page or shadow root the bar is in, kept so it can be told when the bar leaves. */
  #page: Node | null = null;
  #parts!: {
    bar: HTMLElement;
    query: HTMLInputElement;
    replacement: HTMLInputElement;
    count: HTMLElement;
    message: HTMLElement;
    replaceRow: HTMLElement;
    showsReplace: Toggle;
    matchCase: Toggle;
    wholeWord: Toggle;
    /** The buttons that need a match. */
    onMatches: readonly Button[];
  };

  override connectedCallback(): void {
    super.connectedCallback();
    this.#page = this.getRootNode();
    this.#page.dispatchEvent(new CustomEvent(FIND_BAR_CHANGE_EVENT));
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.#page?.dispatchEvent(new CustomEvent(FIND_BAR_CHANGE_EVENT));
    this.#page = null;
  }

  /** Whether the bar shows. */
  get isOpen(): boolean {
    return this.#parts !== undefined && !this.#parts.bar.hidden;
  }

  /**
   * Shows the bar and puts the focus in it. Text selected in one block becomes the text to find; the search starts at
   * the selection. `replace` also shows the replace field.
   */
  open({ replace = false }: { replace?: boolean } = {}): void {
    const controller = this.controller;
    if (!controller || !this.#parts) return;
    const { query, showsReplace } = this.#parts;
    const selected = selectedText(controller);
    if (selected) query.value = selected;
    if (!this.isOpen || selected) this.#from = searchStart(controller.selection);
    if (replace && !isReadOnly(controller)) showsReplace.pressed = true;
    this.#show(controller);
  }

  #show(controller: EditorController): void {
    const { bar, query } = this.#parts;
    bar.hidden = false;
    this.#syncReplaceRow();
    this.#say("");
    query.focus();
    query.select();
    this.#search();
    this.#showCurrent();
  }

  /** Hides the bar and gives the text the focus, with the match stepped to selected. */
  close(): void {
    const controller = this.controller;
    if (!controller || !this.isOpen) return;
    if (this.#searchTimer !== undefined) this.#search();
    const match = this.#matches[this.#current];
    this.#hide();
    focusText(controller);
    if (!match) return;
    const { blockId, from, to } = match;
    controller.apply({ ops: [], actor: controller.actor, selectionBefore: controller.selection, selectionAfter: { kind: "text", anchor: { blockId, offset: from }, head: { blockId, offset: to } }, addToHistory: false });
  }

  /**
   * Goes to the next match, or the one before it, and around at the document's ends. A closed bar opens with what it
   * last looked for, at the match after or before the caret.
   */
  step(direction: 1 | -1): void {
    const controller = this.controller;
    if (!controller || !this.#parts) return;
    if (!this.isOpen) {
      const caret = searchStart(controller.selection);
      this.#from = caret;
      this.#show(controller);
      const match = this.#matches[this.#current];
      const isAtCaret = match !== undefined && match.blockId === caret?.blockId && match.from === caret.offset;
      // Opening went to the first match from the caret on already.
      if (direction === 1 && !isAtCaret) return;
    }
    this.#say("");
    if (this.#searchTimer !== undefined) this.#search();
    const count = this.#matches.length;
    if (count === 0) return;
    this.#goTo((this.#current + direction + count) % count);
    this.#showCurrent();
  }

  protected build(): void {
    const tooltipId = uniqueId("molat-find-tip");
    const inner = (hint: Hint, icon: string) => `<button type="button" class="molat-button" aria-label="${hint.label}"${keyshortcutsAttribute(hint)}>${icon}</button>`;
    const button = (action: string, icon: string) => withTooltip(tooltipId, action, `<ui-button data-action="${action}" focusable-when-disabled>${inner(hints[action]!, icon)}</ui-button>`);
    const toggle = (option: string, icon: string) => withTooltip(tooltipId, option, `<ui-toggle data-option="${option}">${inner(hints[option]!, icon)}</ui-toggle>`);
    const field = (name: string, label: string) =>
      `<ui-input><input name="${name}" type="text" class="molat-find-input" aria-label="${label}" placeholder="${label}" maxlength="${MAX_FIND_LENGTH}" autocomplete="off" autocapitalize="off" spellcheck="false" /></ui-input>`;
    setMarkup(this, `
      <div class="molat-popup molat-find-bar" role="search" aria-label="Find in the document" hidden>
        <div class="molat-find-row">
          ${toggle("replace", icons.replace)}
          ${field("query", "Find")}
          <span class="molat-find-count" role="status"></span>
          ${button("previous", icons.chevronUp)}${button("next", icons.chevronDown)}
          ${toggle("matchCase", icons.matchCase)}${toggle("wholeWord", icons.wholeWord)}
          ${button("close", icons.close)}
        </div>
        <div class="molat-find-row molat-find-replace" hidden>
          ${field("replacement", "Replace with")}
          <ui-button data-action="replace" focusable-when-disabled><button type="button" class="molat-button">Replace</button></ui-button>
          <ui-button data-action="replace-all" focusable-when-disabled><button type="button" class="molat-button">Replace all</button></ui-button>
        </div>
        <p class="molat-find-message" role="status"></p>
      </div>
      ${tooltipHtml(tooltipId)}
    `);
    connectTooltip(this, tooltipId, hints);
    const actions = [...this.querySelectorAll<Button>("ui-button[data-action]")];
    this.#parts = {
      bar: this.querySelector(".molat-find-bar")!,
      query: this.querySelector('input[name="query"]')!,
      replacement: this.querySelector('input[name="replacement"]')!,
      count: this.querySelector(".molat-find-count")!,
      message: this.querySelector(".molat-find-message")!,
      replaceRow: this.querySelector(".molat-find-replace")!,
      showsReplace: this.querySelector('ui-toggle[data-option="replace"]')!,
      matchCase: this.querySelector('ui-toggle[data-option="matchCase"]')!,
      wholeWord: this.querySelector('ui-toggle[data-option="wholeWord"]')!,
      onMatches: actions.filter((action) => action.dataset["action"] !== "close"),
    };
    const { bar, query, replacement, showsReplace, matchCase, wholeWord } = this.#parts;
    const run: Record<string, () => void> = {
      previous: () => this.step(-1),
      next: () => this.step(1),
      close: () => this.close(),
      replace: () => this.#replace(),
      "replace-all": () => this.#replaceAll(),
    };
    for (const action of actions) action.addEventListener("action", run[action.dataset["action"]!]!);
    const searchAgain = () => {
      this.#say("");
      this.#search();
      this.#showCurrent();
    };
    query.addEventListener("input", searchAgain);
    // ui-sdk sets `pressed` after its event.
    for (const option of [matchCase, wholeWord]) option.addEventListener("pressedchange", () => queueMicrotask(searchAgain));
    showsReplace.addEventListener("pressedchange", () =>
      queueMicrotask(() => {
        this.#syncReplaceRow();
        if (showsReplace.pressed) replacement.focus();
      }),
    );
    // Pressing a button with a pointer leaves the focus in its field, so the next Enter still steps or replaces.
    bar.addEventListener("mousedown", (event) => {
      if ((event.target as Element).closest("button")) event.preventDefault();
    });
    bar.addEventListener("keydown", (event) => this.#onKeyDown(event));
  }

  protected update(controller: EditorController, change?: EditorChange): void {
    if (!change) this.#page?.dispatchEvent(new CustomEvent(FIND_BAR_CHANGE_EVENT));
    if (!this.isOpen) return;
    if (!change) return this.#syncReplaceRow();
    if (!change.docChanged) return;
    for (const op of change.transaction.ops) this.#from = this.#from && mapPoint(this.#from, { op });
    this.#searchTimer ??= setTimeout(() => this.#search(), Math.max(SEARCH_INTERVAL, this.#searchTime * SEARCH_SHARE));
  }

  protected override release(): void {
    if (this.#parts) this.#hide();
  }

  #hide(): void {
    clearTimeout(this.#searchTimer);
    this.#searchTimer = undefined;
    this.#parts.bar.hidden = true;
    this.#matches = [];
    this.#current = -1;
    this.#mark();
  }

  /** Shows the replace row while its toggle is pressed and the text can be edited. */
  #syncReplaceRow(): void {
    const { showsReplace, replaceRow, query } = this.#parts;
    showsReplace.hidden = this.controller !== null && isReadOnly(this.controller);
    const isShown = !showsReplace.hidden && showsReplace.pressed;
    if (!isShown && replaceRow.contains(this.ownerDocument.activeElement)) query.focus();
    replaceRow.hidden = !isShown;
  }

  #onKeyDown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    const { query, replacement, showsReplace } = this.#parts;
    const step = stepOf(event);
    if (step) this.step(step);
    else if (event.key === "Escape") this.close();
    else if (event.key === "Enter" && event.target === query) this.step(event.shiftKey ? -1 : 1);
    else if (event.key === "Enter" && event.target === replacement) this.#replace();
    else if (matchesShortcut(event, findShortcuts.find)) {
      query.focus();
      query.select();
    } else if (matchesShortcut(event, findShortcuts.replace)) {
      if (showsReplace.hidden) return event.preventDefault();
      showsReplace.pressed = true;
      this.#syncReplaceRow();
      replacement.focus();
      replacement.select();
    } else return;
    event.preventDefault();
  }

  /** Finds the text again and goes to the match at or after `#from`. Moves nothing on screen. */
  #search(): void {
    clearTimeout(this.#searchTimer);
    this.#searchTimer = undefined;
    const controller = this.controller;
    if (!controller) return;
    const startedAt = performance.now();
    const query = this.#parts.query;
    const options = this.#options;
    this.#matches = shownView(controller)?.findText(query.value, options) ?? findText(controller.doc, query.value, options);
    const from = this.#from && findBlock(controller.doc, this.#from.blockId) ? this.#from : null;
    // With its block gone, the search stays about where it was.
    const index = from ? firstAtOrAfter(this.#matches, from, controller.doc) : Math.max(this.#current, 0);
    this.#goTo(Math.min(index, this.#matches.length - 1));
    this.#searchTime = performance.now() - startedAt;
  }

  get #options(): { matchCase: boolean; wholeWord: boolean } {
    return { matchCase: this.#parts.matchCase.pressed, wholeWord: this.#parts.wholeWord.pressed };
  }

  #goTo(index: number): void {
    this.#current = index;
    const match = this.#matches[index];
    if (match) this.#from = { blockId: match.blockId, offset: match.from };
    const { query, count, onMatches } = this.#parts;
    count.textContent = query.value === "" ? "" : match ? `${index + 1} of ${this.#matches.length}` : "No results";
    count.toggleAttribute("data-none", query.value !== "" && !match);
    for (const button of onMatches) button.disabled = !match;
    this.#mark();
  }

  /** Marks the matches in the text. While someone types in a block, its marks keep up at once. */
  #mark(): void {
    if (!this.controller) return;
    const query = this.#parts.query.value;
    const options = this.#options;
    const findInBlock = ({ children: _, ...block }: Block) => findText({ blocks: [block] }, query, options);
    shownView(this.controller)?.showFoundText(this.#matches, this.#matches[this.#current], this.isOpen && query !== "" ? findInBlock : undefined);
  }

  #showCurrent(): void {
    const match = this.#matches[this.#current];
    if (match && this.controller) shownView(this.controller)?.scrollToText(match, this.#parts.bar);
  }

  /** Replaces the match stepped to, and goes to the next one after the new text. */
  #replace(): void {
    if (this.#searchTimer !== undefined) this.#search();
    const match = this.#matches[this.#current];
    if (!match) return;
    // This point moves past the text put there, also when a suggestion leaves the old text in place.
    this.#from = { blockId: match.blockId, offset: match.to };
    if (!this.#run([match])) {
      this.#from = { blockId: match.blockId, offset: match.from };
      return;
    }
    this.#search();
    this.#showCurrent();
  }

  #replaceAll(): void {
    if (this.#searchTimer !== undefined) this.#search();
    const count = Math.min(this.#matches.length, MAX_REPLACED_AT_ONCE);
    const hasMore = this.#matches.length > count;
    const isSuggesting = this.controller?.isActive("suggesting") ?? false;
    if (count === 0 || !this.#run(this.#matches.slice(0, count))) return;
    this.#search();
    const done = isSuggesting ? `Suggested ${count === 1 ? "1 replacement" : `${count} replacements`}` : `Replaced ${count}`;
    this.#say(hasMore ? `${done}. Replace all again for the rest.` : done);
  }

  /** Runs one replacement, as one undo step. False, with the reason shown, when the editor refuses it. */
  #run(ranges: readonly TextRange[]): boolean {
    const controller = this.controller;
    if (!controller) return false;
    const result = runEdit(controller, "replaceText", { ranges, text: this.#parts.replacement.value });
    this.#say(result.ok ? "" : result.error.code === "too_complex" ? messages.tooMany : messages.refused);
    return result.ok;
  }

  #say(message: string): void {
    this.#parts.message.textContent = message;
  }
}

/** The place in `matches` (in document order) of the first one at or after `point`; 0 when there is none. */
function firstAtOrAfter(matches: readonly TextRange[], point: Point, doc: Doc): number {
  const before = new Set<string>();
  const pending = [...doc.blocks].reverse();
  while (pending.length > 0) {
    const block = pending.pop()!;
    if (block.id === point.blockId) break;
    before.add(block.id);
    if (block.children) for (let i = block.children.length - 1; i >= 0; i--) pending.push(block.children[i]!);
  }
  const index = matches.findIndex((match) => (match.blockId === point.blockId ? match.from >= point.offset : !before.has(match.blockId)));
  return Math.max(index, 0);
}

/** Where a search from this selection starts: at the start of selected text, or at the first selected block. */
function searchStart(selection: Selection): Point | null {
  if (selection.kind === "text") return selectionStart(selection);
  const [first] = selection.blockIds;
  return first === undefined ? null : { blockId: first, offset: 0 };
}

/** The selected text, when it is some text of one block and short enough to be something to find. */
function selectedText(controller: EditorController): string {
  const { selection } = controller;
  if (selection.kind !== "text" || selection.anchor.blockId !== selection.head.blockId) return "";
  const from = Math.min(selection.anchor.offset, selection.head.offset);
  const to = Math.max(selection.anchor.offset, selection.head.offset);
  if (to === from || to - from > MAX_PREFILL_LENGTH) return "";
  const text = contentText(findBlock(controller.doc, selection.anchor.blockId)?.content ?? []).slice(from, to);
  return /[\uFFFC\r\n]/.test(text) ? "" : text;
}

define("molat-find-bar", MolatFindBar);

declare global {
  interface HTMLElementTagNameMap {
    "molat-find-bar": MolatFindBar;
  }
}
