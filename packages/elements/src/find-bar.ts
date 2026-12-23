import { contentText, createTextSearch, findBlock, firstMatchFrom, mapPoint, MAX_REPLACED_RANGES, MAX_SEARCHED_TEXT, type EditorChange, type EditorController, type Point, type TextRange, type TextSearch } from "@molat/engine";
import { matchesShortcut } from "@ui-sdk/core";
import "@ui-sdk/web/toggle";
import "@ui-sdk/web/tooltip";
import { isRangeSelection, selectionStart } from "./doc-reading.ts";
import { define, EditorElement, FIND_BAR_CHANGE_EVENT, setMarkup, uniqueId } from "./editor-element.ts";
import { connectTooltip, findShortcuts, keyshortcutsAttribute, tooltipHtml, withTooltip, type Hint } from "./formatting.ts";
import { icons } from "./icons.ts";
import { isReadOnly, runEdit } from "./read-only.ts";
import { focusText, scrollToText, showMatches } from "./shown-views.ts";

/** Most matches counted and stepped through; past it the count reads "10,000+". */
const MAX_MATCHES = MAX_REPLACED_RANGES;

/** Least time between two searches while the document keeps changing, in ms. The highlights in an edited block don't wait for it. */
const SEARCH_INTERVAL = 150;
/** On a long document a search takes at most one part in this many of the time. */
const SEARCH_SHARE = 10;

const hints: Record<string, Hint> = {
  replace: { label: "Replace", shortcut: findShortcuts.replace },
  matchCase: { label: "Match case" },
  wholeWord: { label: "Whole word" },
  previous: { label: "Previous match", shortcut: findShortcuts.previous },
  next: { label: "Next match", shortcut: findShortcuts.next },
  close: { label: "Close find bar", shortcut: "escape" },
};

type Toggle = HTMLElement & { pressed: boolean };

/**
 * `<molat-find-bar>`: finds text in the document and replaces it. Put it right before its `<molat-editor>`: it takes no
 * space until it opens, then stays at the top while the page scrolls. Mod+F in the text opens it, Mod+Alt+F with the
 * replace field, and the toolbar shows a Find button. Matches are highlighted for this person only. While the editor
 * is read-only, it only finds.
 */
export class MolatFindBar extends EditorElement {
  #search: TextSearch = createTextSearch({ text: "" });
  #matches: readonly TextRange[] = [];
  #isComplete = true;
  /** The current match's place in `#matches`; -1 when there is none. */
  #index = -1;
  /** Where the search starts from: the caret when the bar opened, then the match stepped to. Follows edits. */
  #place: Point | null = null;
  #nextSearch: ReturnType<typeof setTimeout> | undefined;
  #searchMs = 0;
  /** The page or shadow root the bar is in, kept so it can be told when the bar leaves. */
  #page: Node | null = null;

  #parts!: {
    bar: HTMLElement;
    find: HTMLInputElement;
    count: HTMLElement;
    replaceToggle: Toggle;
    replaceRow: HTMLElement;
    replacement: HTMLInputElement;
    problem: HTMLElement;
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

  get isOpen(): boolean {
    return this.#parts !== undefined && !this.#parts.bar.hidden;
  }

  /** Opens the bar, or goes back to its field, looking for the selected text when it is within one line. `replace` also shows the replace field. */
  open({ replace = false }: { replace?: boolean } = {}): void {
    const controller = this.controller;
    if (!controller || !this.#parts) return;
    const selected = selectedText(controller);
    if (selected !== null) this.#parts.find.value = selected;
    if (replace && !isReadOnly(controller)) this.#parts.replaceToggle.pressed = true;
    this.#show(controller);
  }

  /** Opens the bar with what it looked for last, at the match after or before the caret. */
  openAtCaret(direction: "next" | "previous"): void {
    const controller = this.controller;
    if (!controller || !this.#parts) return;
    this.#show(controller);
    const current = this.#matches[this.#index];
    const isAtCaret = current !== undefined && current.blockId === this.#place?.blockId && current.from === this.#place.offset;
    // Opening is already at the first match from the caret on.
    if (direction === "previous" || isAtCaret) this.#step(direction === "next" ? 1 : -1);
  }

  #show(controller: EditorController): void {
    const { bar, find } = this.#parts;
    bar.hidden = false;
    this.#place = selectionStart(controller.selection) ?? this.#place;
    this.#showReplace();
    this.#lookUp();
    find.focus({ preventScroll: true });
    find.select();
  }

  /** Closes the bar, with the caret at the start of the current match and the text focused. */
  close(): void {
    const controller = this.controller;
    if (!controller || !this.isOpen) return;
    this.#refreshIfDue();
    const match = this.#matches[this.#index];
    this.#hide(controller);
    if (match) {
      const start = { blockId: match.blockId, offset: match.from };
      controller.apply({ ops: [], actor: controller.actor, selectionAfter: { kind: "text", anchor: start, head: start }, addToHistory: false });
    }
    focusText(controller);
  }

  findNext(): void {
    this.#step(1);
  }

  findPrevious(): void {
    this.#step(-1);
  }

  /** Replaces the current match and goes on to the next one. */
  replaceCurrent(): void {
    this.#refreshIfDue();
    const match = this.#matches[this.#index];
    if (!match) return;
    const before = this.#place;
    // Its end follows the edit to the end of the new text, so a match inside that isn't next.
    this.#place = { blockId: match.blockId, offset: match.to };
    if (!this.#replace([match])) this.#place = before;
    this.#lookUp();
  }

  /** Replaces every match as one undo step. */
  replaceAll(): void {
    this.#refreshIfDue();
    const isEveryMatch = this.#isComplete;
    if (this.#matches.length === 0 || !this.#replace(this.#matches)) return;
    this.#lookUp();
    if (!isEveryMatch) this.#showProblem(`Replaced the first ${MAX_MATCHES.toLocaleString("en")} matches. Replace all again for the rest.`);
  }

  #replace(ranges: readonly TextRange[]): boolean {
    const result = runEdit(this.controller!, "replaceText", { ranges, text: this.#parts.replacement.value });
    this.#showProblem(result.ok ? "" : result.error.message);
    return result.ok;
  }

  protected build(): void {
    const tooltipId = uniqueId("molat-find-tip");
    const button = (action: string, icon: string) =>
      withTooltip(tooltipId, action, `<button type="button" class="molat-button" data-action="${action}" aria-label="${hints[action]!.label}"${keyshortcutsAttribute(hints[action]!)}>${icon}</button>`);
    const toggle = (option: string, icon: string) =>
      withTooltip(tooltipId, option, `<ui-toggle data-option="${option}"><button type="button" class="molat-button" aria-label="${hints[option]!.label}"${keyshortcutsAttribute(hints[option]!)}>${icon}</button></ui-toggle>`);
    const field = (name: string, label: string) =>
      `<input name="${name}" type="text" class="molat-find-input" aria-label="${label}" placeholder="${label}" maxlength="${MAX_SEARCHED_TEXT}" autocomplete="off" autocapitalize="off" spellcheck="false" />`;
    setMarkup(this, `
      <div class="molat-find" role="search" aria-label="Find in document" hidden>
        <div class="molat-find-row">
          ${toggle("replace", icons.replace)}
          ${field("find", "Find")}
          <span class="molat-find-count" role="status"></span>
          ${toggle("matchCase", icons.matchCase)}${toggle("wholeWord", icons.wholeWord)}
          ${button("previous", icons.chevronUp)}${button("next", icons.chevronDown)}${button("close", icons.close)}
        </div>
        <div class="molat-find-row" data-replace hidden>
          ${field("replacement", "Replace with")}
          <button type="button" class="molat-button molat-find-text-button" data-action="replaceCurrent">Replace</button>
          <button type="button" class="molat-button molat-find-text-button" data-action="replaceAll">Replace all</button>
        </div>
        <p class="molat-find-problem" role="alert"></p>
      </div>
      ${tooltipHtml(tooltipId)}
    `);
    connectTooltip(this, tooltipId, hints);
    this.#parts = {
      bar: this.querySelector(".molat-find")!,
      find: this.querySelector('input[name="find"]')!,
      count: this.querySelector(".molat-find-count")!,
      replaceToggle: this.querySelector('ui-toggle[data-option="replace"]')!,
      replaceRow: this.querySelector(".molat-find-row[data-replace]")!,
      replacement: this.querySelector('input[name="replacement"]')!,
      problem: this.querySelector(".molat-find-problem")!,
    };
    const { bar, find, replacement } = this.#parts;
    find.addEventListener("input", () => this.#lookUp());
    replacement.addEventListener("input", () => this.#showProblem(""));
    bar.addEventListener("keydown", (event) => this.#onKeyDown(event));
    // Pressing a button leaves focus where it is, in a field or in the text.
    bar.addEventListener("mousedown", (event) => {
      if ((event.target as Element).closest("button")) event.preventDefault();
    });
    bar.addEventListener("click", (event) => {
      const action = (event.target as Element).closest<HTMLElement>("button[data-action]")?.dataset.action;
      if (action === "next") this.findNext();
      else if (action === "previous") this.findPrevious();
      else if (action === "close") this.close();
      else if (action === "replaceCurrent") this.replaceCurrent();
      else if (action === "replaceAll") this.replaceAll();
    });
    // Read once the toggle has changed: ui-sdk sets `pressed` after its event, which doesn't bubble.
    bar.addEventListener(
      "pressedchange",
      () =>
        queueMicrotask(() => {
          this.#showReplace();
          this.#lookUp();
        }),
      true,
    );
  }

  protected update(controller: EditorController, change?: EditorChange): void {
    if (!this.isOpen) return;
    if (!change) this.#showReplace();
    if (!change?.docChanged) return;
    for (const op of change.transaction.ops) this.#place = this.#place && mapPoint(this.#place, { op });
    this.#nextSearch ??= setTimeout(() => this.#refresh(controller), Math.max(SEARCH_INTERVAL, this.#searchMs * SEARCH_SHARE));
  }

  protected override release(): void {
    if (this.controller && this.isOpen) this.#hide(this.controller);
  }

  #hide(controller: EditorController): void {
    clearTimeout(this.#nextSearch);
    this.#nextSearch = undefined;
    this.#parts.bar.hidden = true;
    this.#showProblem("");
    this.#matches = [];
    this.#index = -1;
    showMatches(controller, null);
  }

  #onKeyDown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    const { find, replacement } = this.#parts;
    const isIn = (field: HTMLInputElement) => event.target === field && event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (event.key === "Escape") this.close();
    else if (isIn(find)) this.#step(event.shiftKey ? -1 : 1);
    else if (isIn(replacement)) this.replaceCurrent();
    else if (matchesShortcut(event, findShortcuts.next)) this.findNext();
    else if (matchesShortcut(event, findShortcuts.previous)) this.findPrevious();
    else if (matchesShortcut(event, findShortcuts.find)) find.select(), find.focus();
    else if (matchesShortcut(event, findShortcuts.replace)) {
      if (this.controller && isReadOnly(this.controller)) return;
      this.#parts.replaceToggle.pressed = true;
      this.#showReplace();
      replacement.select();
      replacement.focus();
    } else return;
    event.preventDefault();
  }

  /** Shows the replace row while its toggle is pressed and the text can be edited. */
  #showReplace(): void {
    const { replaceToggle, replaceRow, find } = this.#parts;
    const canReplace = this.controller !== null && !isReadOnly(this.controller);
    const isShown = canReplace && replaceToggle.pressed;
    if (!isShown && replaceRow.contains(this.ownerDocument.activeElement)) find.focus();
    replaceRow.hidden = !isShown;
    replaceToggle.hidden = !canReplace;
  }

  /** Searches for what the bar says now and scrolls to the current match. */
  #lookUp(): void {
    const controller = this.controller;
    if (!controller || !this.isOpen) return;
    const isPressed = (option: string) => this.querySelector<Toggle>(`ui-toggle[data-option="${option}"]`)!.pressed;
    this.#search = createTextSearch({ text: this.#parts.find.value, matchCase: isPressed("matchCase"), wholeWord: isPressed("wholeWord") });
    this.#refresh(controller);
    this.#scrollToCurrent();
  }

  #refreshIfDue(): void {
    if (this.#nextSearch !== undefined && this.controller) this.#refresh(this.controller);
  }

  /** Finds the matches again. The current one is the first from `#place` on, else the first of the document. */
  #refresh(controller: EditorController): void {
    clearTimeout(this.#nextSearch);
    this.#nextSearch = undefined;
    const startedAt = performance.now();
    const { matches, isComplete } = this.#search.matchesOf(controller.doc, MAX_MATCHES);
    this.#searchMs = performance.now() - startedAt;
    this.#matches = matches;
    this.#isComplete = isComplete;
    const from = this.#place ? firstMatchFrom(controller.doc, matches, this.#place) : 0;
    // The block it was in is gone: about the same place in the list is the best guess.
    const index = from < 0 ? Math.min(this.#index, matches.length - 1) : from % Math.max(1, matches.length);
    this.#setCurrent(matches.length === 0 ? -1 : Math.max(0, index));
  }

  #setCurrent(index: number): void {
    this.#index = index;
    const { find, count } = this.#parts;
    const total = `${this.#matches.length.toLocaleString("en")}${this.#isComplete ? "" : "+"}`;
    const text = find.value === "" ? "" : index < 0 ? "No results" : `${(index + 1).toLocaleString("en")} of ${total}`;
    // Written only when it changes, so it is announced once.
    if (count.textContent !== text) count.textContent = text;
    showMatches(this.controller!, find.value === "" ? null : { matchesIn: this.#search.matchesIn, current: this.#matches[index] ?? null });
  }

  #step(by: 1 | -1): void {
    this.#refreshIfDue();
    const { length } = this.#matches;
    if (length === 0) return;
    this.#showProblem("");
    this.#setCurrent((this.#index + by + length) % length);
    const { blockId, from } = this.#matches[this.#index]!;
    this.#place = { blockId, offset: from };
    this.#scrollToCurrent();
  }

  #scrollToCurrent(): void {
    const match = this.#matches[this.#index];
    if (match) scrollToText(this.controller!, match);
  }

  #showProblem(message: string): void {
    this.#parts.problem.textContent = message;
  }
}

/** The selected text, when a search can look for it: within one block, not too long, with no line break or atom in it. */
function selectedText({ doc, selection }: EditorController): string | null {
  if (selection.kind !== "text" || !isRangeSelection(selection) || selection.anchor.blockId !== selection.head.blockId) return null;
  const from = Math.min(selection.anchor.offset, selection.head.offset);
  const to = Math.max(selection.anchor.offset, selection.head.offset);
  const text = contentText(findBlock(doc, selection.anchor.blockId)?.content ?? []).slice(from, to);
  return text.length > MAX_SEARCHED_TEXT || /[\r\n\uFFFC]/.test(text) ? null : text;
}

define("molat-find-bar", MolatFindBar);

declare global {
  interface HTMLElementTagNameMap {
    "molat-find-bar": MolatFindBar;
  }
}
