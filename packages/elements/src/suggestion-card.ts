import type { EditorController } from "@molat/engine";
import "@ui-sdk/web/popover";
import { isRangeSelection } from "./doc-reading.ts";
import { define, EditorElement, setMarkup } from "./editor-element.ts";
import { markInstant } from "./input-modality.ts";
import { authorNamesOf, focusText, isInText, isShownIn, screenRectOf } from "./shown-views.ts";
import { BLOCK_SUGGESTION_ATTR, SUGGESTED_CHANGE_ATTR } from "@molat/view";
import { appendBlockChanges } from "./suggestion-changes.ts";
import {
  authorLabel,
  changeOf,
  kindLabel,
  placeOf,
  shortened,
  suggestionAtCaret,
  suggestionsIn,
  swapInsertionOperations,
  type PendingSuggestion,
  type SuggestionDetailsLookup,
  type SuggestionDetailsView,
} from "./suggestion-reading.ts";
import { isReadOnly, runEdit } from "./read-only.ts";

type PopoverElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

/** How long the pointer may be off a suggestion and its card before the card goes. */
const HOVER_LEAVE_DELAY = 250;

/** The most alternative wordings a card lists (a backend keeps at most this many). */
const MAX_ALTERNATIVES = 8;

/** How long after a failed details lookup the card asks again. */
const DETAILS_RETRY_DELAY = 30_000;

/**
 * The elements a card opens over: suggested text, and blocks suggested new, removed or changed. A block
 * after a suggested break is not one: only its paragraph mark is suggested, and the caret opens that.
 */
const HOVERABLE = `ins[data-suggestion], del[data-suggestion], [${BLOCK_SUGGESTION_ATTR}]:not([${SUGGESTED_CHANGE_ATTR}="split"], [${SUGGESTED_CHANGE_ATTR}="join"])`;

function suggestionOfElement(element: Element): string | null {
  return element.getAttribute("data-suggestion") ?? element.getAttribute(BLOCK_SUGGESTION_ATTR);
}

/** Where the card sits: the suggestion's own element when the pointer is over one, else the suggestion's text. */
interface CardTarget {
  readonly id: string;
  readonly element: Element | null;
}

/**
 * `<molat-suggestion-card>`: a small card beside the suggestion the caret is in or the pointer is over,
 * in the text or on a whole block.
 * It says who suggested what, of which kind, why and with which other wordings (when `details` can find them), and
 * has Accept and Reject. It never takes focus from the text. Set `controller`, and `details` to look
 * up a suggestion's details (for example `(id) => backend.suggestionDetails.get(documentId, id)`).
 * Mod+Alt+Enter and Mod+Alt+Backspace in the text accept and reject the suggestion at the caret.
 */
export class MolatSuggestionCard extends EditorElement {
  protected static override readonly earlyProperties: readonly string[] = ["controller", "details"];

  #details: SuggestionDetailsLookup | null = null;
  /** Details already found, by suggestion id; `null` when there were none. Kept until `details` is set again. */
  readonly #found = new Map<string, SuggestionDetailsView | null>();
  /** When a lookup last failed, by suggestion id: asked again once DETAILS_RETRY_DELAY has passed. */
  readonly #failedAt = new Map<string, number>();
  #hovered: CardTarget | null = null;
  #leaveTimer: ReturnType<typeof setTimeout> | undefined;
  /** What the card was dismissed over, so it stays closed until the caret or pointer moves to another suggestion. */
  #dismissedOver: string | null = null;
  /** The suggestion the card shows now, and the anchor it sits at. */
  #shown: { readonly id: string; readonly element: Element | null } | null = null;
  /** What the card body was last drawn from, so an unchanged card isn't redrawn. */
  #drawnKey = "";
  /** Suggestions whose details are being looked up. */
  readonly #pending = new Set<string>();
  #stopHoverEvents: (() => void) | null = null;
  /** Whether a pointer press in the text is under way: the person placing the caret, not leaving the card. */
  #isPressingText = false;
  #content!: HTMLElement;
  #body!: HTMLElement;

  /** Finds a suggestion's kind, reason and alternatives. Without it the card shows only the author and the change. */
  get details(): SuggestionDetailsLookup | null {
    return this.#details;
  }

  set details(lookup: SuggestionDetailsLookup | null) {
    this.#details = lookup;
    this.#found.clear();
    this.#failedAt.clear();
    if (this.controller && this.isConnected) this.update(this.controller);
  }

  /** The suggestion the card is showing, or null while it's closed. */
  get suggestion(): string | null {
    return this.#popover()?.open ? (this.#shown?.id ?? null) : null;
  }

  /** Moves focus to the card's Accept button (Alt+F10 in the text), when the card is showing. Returns whether it did. Escape there gives the text focus back. */
  focusFloatingMenu(): boolean {
    if (!this.#popover()?.open) return false;
    markInstant(this.#content, true);
    const accept = this.#content.querySelector<HTMLButtonElement>('button[data-action="accept"]');
    if (!accept || accept.disabled) return false;
    accept.focus();
    return true;
  }

  protected build(): void {
    setMarkup(this, `
      <ui-popover class="molat-suggestion-card">
        <ui-popover-content class="molat-popup molat-suggestion-card-content" aria-label="Suggestion"
          initial-focus="none" final-focus="none" side="bottom" align="start" side-offset="8" collision-padding="8">
          <div class="molat-suggestion-card-body"></div>
        </ui-popover-content>
      </ui-popover>
    `);
    this.#content = this.querySelector("ui-popover-content")!;
    this.#body = this.querySelector(".molat-suggestion-card-body")!;

    // Pressing a button with a pointer keeps focus, and so the caret, in the text.
    this.#content.addEventListener("mousedown", (event) => event.preventDefault());
    this.#content.addEventListener("click", (event) => this.#onClick(event));
    // Escape from inside the card gives the text focus back; the caret is untouched.
    this.#content.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.defaultPrevented && this.controller) focusText(this.controller);
    });
    this.#popover().addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      // A press in the text, or the focus it brings, is the person placing the caret: the card follows the caret, it isn't dismissed.
      if (!value && (reason === "outside-press" || reason === "focus-out") && this.#isPressingText) {
        event.preventDefault();
        return;
      }
      if (value || reason === "imperative") return;
      markInstant(this.#content);
      this.#dismissedOver = this.#shown?.id ?? null;
    });
  }

  protected update(controller: EditorController): void {
    this.#stopHoverEvents ??= this.#listenForPointer();
    this.#place(controller);
  }

  protected override release(): void {
    this.#stopHoverEvents?.();
    this.#stopHoverEvents = null;
    clearTimeout(this.#leaveTimer);
    this.#hovered = null;
  }

  #popover(): PopoverElement {
    return this.querySelector("ui-popover") as PopoverElement;
  }

  /** Follows the pointer over suggestions in the controller's text, and over the card itself. Another editor on the page can show the same suggestions. */
  #listenForPointer(): () => void {
    const events = new AbortController();
    const doc = this.ownerDocument;
    // On the window, which ui-sdk's outside-press check may run on before the document sees the press.
    const top: EventTarget = doc.defaultView ?? doc;
    const press = { signal: events.signal, capture: true };
    top.addEventListener("pointerdown", (event) => (this.#isPressingText = this.controller !== null && isInText(this.controller, event.target as Node | null)), press);
    // Cleared after the click that follows, which is when the popover decides.
    const release = () => setTimeout(() => (this.#isPressingText = false));
    top.addEventListener("pointerup", release, press);
    top.addEventListener("pointercancel", release, press);
    doc.addEventListener(
      "pointerover",
      (event) => {
        const target = event.target as Element | null;
        if (!target || typeof target.closest !== "function") return;
        if (this.#content.contains(target)) {
          clearTimeout(this.#leaveTimer);
          return;
        }
        const element = target.closest(HOVERABLE);
        const id = element && suggestionOfElement(element);
        const controller = this.controller;
        if (element && id && controller && isShownIn(controller, element) && suggestionsIn(controller.doc).some((suggestion) => suggestion.id === id)) {
          clearTimeout(this.#leaveTimer);
          if (this.#hovered?.id === id && this.#hovered.element === element) return;
          this.#hovered = { id, element };
          this.#update();
          return;
        }
        if (!this.#hovered) return;
        clearTimeout(this.#leaveTimer);
        this.#leaveTimer = setTimeout(() => {
          this.#hovered = null;
          this.#update();
        }, HOVER_LEAVE_DELAY);
      },
      { signal: events.signal },
    );
    // A click on the suggestion the card was dismissed over asks for the card again.
    doc.addEventListener("click", ({ target }) => {
      const pressed = target instanceof Element ? target.closest(HOVERABLE) : null;
      if (!pressed || !this.controller || !isShownIn(this.controller, pressed) || this.#dismissedOver === null || suggestionOfElement(pressed) !== this.#dismissedOver) return;
      this.#dismissedOver = null;
      this.#update();
    }, { signal: events.signal });
    return () => events.abort();
  }

  #update(): void {
    if (this.controller) this.update(this.controller);
  }

  /** The suggestion to show: the hovered one, else the one at the caret. */
  #targetFor(controller: EditorController): { suggestion: PendingSuggestion; element: Element | null } | null {
    const suggestions = suggestionsIn(controller.doc);
    if (this.#hovered) {
      const hovered = suggestions.find((suggestion) => suggestion.id === this.#hovered!.id);
      if (hovered) return { suggestion: hovered, element: this.#hovered.element };
      this.#hovered = null; // accepted, rejected or gone
    }
    if (suggestions.length === 0) return null;
    const suggestion = suggestionAtCaret(controller.doc, controller.selection);
    return suggestion ? { suggestion, element: null } : null;
  }

  #place(controller: EditorController): void {
    const popover = this.#popover();
    const target = this.#targetFor(controller);
    if (this.#dismissedOver !== null && this.#dismissedOver !== target?.suggestion.id) this.#dismissedOver = null;
    const close = () => {
      if (!popover.open) return;
      markInstant(this.#content);
      popover.api.close();
    };
    if (!target || this.#dismissedOver !== null || (this.#hovered === null && isRangeSelection(controller.selection))) return close();
    const anchor = target.element ? this.#anchorAtHovered(controller, target.suggestion, target.element) : this.#anchorAtText(controller, target.suggestion);
    if (!target.element && !anchor) return close();
    this.#shown = { id: target.suggestion.id, element: target.element };
    this.#render(controller, target.suggestion);
    // Opened by hovering: it animates in. Opened by moving the caret with keys: it doesn't.
    markInstant(this.#content, target.element ? false : undefined);
    void popover.api.open({ anchor });
    void this.#loadDetails(controller, target.suggestion);
  }

  /**
   * The hovered element of the suggestion. When the view draws the block again the element is replaced:
   * the card then moves to the suggestion's new element, or to its text.
   */
  #anchorAtHovered(controller: EditorController, suggestion: PendingSuggestion, hovered: Element): { getBoundingClientRect(): DOMRect } {
    const root = hovered.closest(".molat-view") ?? (hovered.getRootNode() as ParentNode);
    let element = hovered;
    let atText: { getBoundingClientRect(): DOMRect } | null | undefined;
    return {
      getBoundingClientRect: () => {
        if (!element.isConnected) {
          const again = [...root.querySelectorAll(HOVERABLE)].find((candidate) => suggestionOfElement(candidate) === suggestion.id);
          if (again) {
            element = again;
            if (this.#hovered?.id === suggestion.id) this.#hovered = { id: suggestion.id, element: again };
          }
        }
        if (element.isConnected) return element.getBoundingClientRect();
        atText ??= this.#anchorAtText(controller, suggestion);
        return atText?.getBoundingClientRect() ?? element.getBoundingClientRect();
      },
    };
  }

  /** Something the popover can sit beside: the suggestion's text, as the view measures it. Null while it's off screen. */
  #anchorAtText(controller: EditorController, suggestion: PendingSuggestion): { getBoundingClientRect(): DOMRect } | null {
    const measure = () => {
      try {
        return screenRectOf(controller, placeOf(suggestion)) ?? screenRectOf(controller, controller.selection);
      } catch {
        return null; // the suggestion went away between two measurements
      }
    };
    let last = measure();
    if (!last) return null;
    return {
      getBoundingClientRect() {
        last = measure() ?? last;
        return new DOMRect(last!.x, last!.y, last!.width, last!.height);
      },
    };
  }

  /** Looks the details up once per suggestion (again a while after a failure), then draws them if the card still shows it. */
  async #loadDetails(controller: EditorController, suggestion: PendingSuggestion): Promise<void> {
    const lookup = this.#details;
    if (!lookup || this.#found.has(suggestion.id) || this.#pending.has(suggestion.id)) return;
    const failedAt = this.#failedAt.get(suggestion.id);
    if (failedAt !== undefined && Date.now() - failedAt < DETAILS_RETRY_DELAY) return;
    this.#pending.add(suggestion.id);
    let details: SuggestionDetailsView | null = null;
    let isFailed = false;
    try {
      details = readDetails(await lookup(suggestion.id));
    } catch {
      isFailed = true; // the card works without them, and asks again later
    }
    this.#pending.delete(suggestion.id);
    if (this.#details !== lookup) return; // a new lookup was set meanwhile
    if (isFailed) {
      this.#failedAt.set(suggestion.id, Date.now());
      return;
    }
    this.#failedAt.delete(suggestion.id);
    this.#found.set(suggestion.id, details);
    const current = this.controller;
    if (current === controller && this.#shown?.id === suggestion.id && this.#popover().open) {
      const again = suggestionsIn(controller.doc).find((candidate) => candidate.id === suggestion.id);
      if (again) this.#render(controller, again);
    }
  }

  #render(controller: EditorController, suggestion: PendingSuggestion): void {
    const doc = this.ownerDocument;
    const make = (tag: string, className: string, text?: string): HTMLElement => {
      const element = doc.createElement(tag);
      element.className = className;
      if (text !== undefined) element.textContent = text;
      return element;
    };
    const { inserted, deleted } = changeOf(controller.doc, suggestion);
    const details = this.#found.get(suggestion.id) ?? null;

    const author = make("p", "molat-suggestion-author");
    author.append("Suggested by ", make("strong", "", authorLabel(suggestion.author, authorNamesOf(controller))));
    if (details?.skill) author.append(` · ${shortened(details.skill, 60)}`);

    const change = make("p", "molat-suggestion-change");
    if (deleted) change.append(make("del", "molat-suggestion-deleted", shortened(deleted)));
    if (deleted && inserted) change.append(" ");
    if (inserted) change.append(make("ins", "molat-suggestion-inserted", shortened(inserted)));

    appendBlockChanges(change, controller, suggestion);

    const parts: HTMLElement[] = [author, change];
    const kind = kindLabel(details?.kind);
    if (kind) parts.push(make("p", "molat-suggestion-kind", kind));
    if (details?.reason) parts.push(make("p", "molat-suggestion-reason", shortened(details.reason, 400)));
    // Each wording keeps its place in the list, so an empty one before it doesn't shift the buttons.
    const alternatives = suggestion.insertions.length > 0 ? (details?.alternatives ?? []).slice(0, MAX_ALTERNATIVES).map((wording, index) => ({ wording, index })).filter((entry) => entry.wording !== "") : [];
    if (alternatives.length > 0) {
      const list = make("ul", "molat-suggestion-alternatives");
      for (const { wording, index } of alternatives) {
        const item = doc.createElement("li");
        const pick = make("button", "molat-button molat-suggestion-alternative", shortened(wording));
        pick.setAttribute("type", "button");
        pick.setAttribute("data-alternative", String(index));
        pick.setAttribute("aria-label", `Use "${shortened(wording, 80)}" instead`);
        item.append(pick);
        list.append(item);
      }
      parts.push(make("p", "molat-suggestion-heading", "Other wordings"), list);
    }

    const actions = make("div", "molat-suggestion-actions");
    for (const [action, label] of [["reject", "Reject"], ["accept", "Accept"]] as const) {
      const button = make("button", "molat-button molat-suggestion-action", label);
      button.setAttribute("type", "button");
      button.setAttribute("data-action", action);
      button.setAttribute("aria-label", `${label} suggestion`);
      actions.append(button);
    }
    parts.push(actions);
    if (isReadOnly(controller)) for (const part of parts) for (const button of part.querySelectorAll("button")) button.disabled = true;

    // Written only when it changes: a card redrawn on every keystroke would lose the button under the pointer.
    const key = parts.map((part) => part.outerHTML).join("");
    if (this.#drawnKey === key && this.#body.getAttribute("data-suggestion") === suggestion.id) return;
    this.#drawnKey = key;
    // The same suggestion drawn again, as when its author's name arrives: the focus stays on the button it was on.
    const focused = (this.getRootNode() as Document | ShadowRoot).activeElement;
    const isSame = this.#body.getAttribute("data-suggestion") === suggestion.id;
    const buttonLike = isSame && focused?.tagName === "BUTTON" && this.#body.contains(focused) ? focused : null;
    this.#body.setAttribute("data-suggestion", suggestion.id);
    this.#body.replaceChildren(...parts);
    if (!buttonLike) return;
    const label = buttonLike.getAttribute("aria-label");
    [...this.#body.querySelectorAll("button")].find((button) => button.getAttribute("aria-label") === label)?.focus({ preventScroll: true });
  }

  #onClick(event: Event): void {
    const controller = this.controller;
    const id = this.#shown?.id;
    const button = (event.target as Element).closest?.("button");
    if (!controller || !id || !button) return;
    const action = button.getAttribute("data-action");
    // The button under the keyboard's focus goes away with the suggestion: the text takes focus back.
    const hadFocus = this.#content.contains(this.ownerDocument.activeElement);
    this.#act(controller, id, button, action);
    if (hadFocus) focusText(controller);
  }

  #act(controller: EditorController, id: string, button: Element, action: string | null): void {
    if (action === "accept") runEdit(controller, "acceptSuggestion", { suggestion: id });
    else if (action === "reject") runEdit(controller, "rejectSuggestion", { suggestion: id });
    else if (button.hasAttribute("data-alternative")) this.#useAlternative(controller, id, Number(button.getAttribute("data-alternative")));
  }

  /** Swaps the suggested text for another wording and accepts, in one transaction and one undo step. */
  #useAlternative(controller: EditorController, id: string, index: number): void {
    const wording = this.#found.get(id)?.alternatives?.[index];
    const suggestion = suggestionsIn(controller.doc).find((candidate) => candidate.id === id);
    if (wording === undefined || !suggestion) return;
    const ops = swapInsertionOperations(controller.doc, suggestion, wording);
    if (!ops) return;
    runEdit(controller, "acceptSuggestion", { suggestion: id }, { before: { ops } });
  }
}

/**
 * The parts of a lookup's answer the card can show: a string kind, reason and skill, and string alternatives (at most
 * MAX_ALTERNATIVES, each kept in its place). Anything else in it is left out; an answer that isn't an object is none.
 */
function readDetails(found: unknown): SuggestionDetailsView | null {
  if (typeof found !== "object" || found === null) return null;
  const { kind, reason, skill, alternatives } = found as Record<string, unknown>;
  return {
    ...(typeof kind === "string" ? { kind } : {}),
    ...(typeof reason === "string" ? { reason } : {}),
    ...(typeof skill === "string" ? { skill } : {}),
    ...(Array.isArray(alternatives) ? { alternatives: alternatives.slice(0, MAX_ALTERNATIVES).map((wording) => (typeof wording === "string" ? wording : "")) } : {}),
  };
}

define("molat-suggestion-card", MolatSuggestionCard);

declare global {
  interface HTMLElementTagNameMap {
    "molat-suggestion-card": MolatSuggestionCard;
  }
}
