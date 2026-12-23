import { findPlace, withContentsWritten, withSuggestionsResolved } from "@molat/engine";
import type { BlockDefinition, Doc, EditorChange, EditorController } from "@molat/engine";
import { slideTitleText, toSlides, type Slide } from "@molat/present";
import "@ui-sdk/web/dialog";
import "@ui-sdk/web/listbox";
import { define, EditorElement, setMarkup } from "./editor-element.ts";
import { escapeHtml } from "./formatting.ts";
import { PresenterChannel, type PresenterMessage } from "./presenter-channel.ts";
import { slideBlocks, type SlideBlocks } from "./slide-blocks.ts";
import { clampIndex as clamp, fitSlide, headingLevel, notesType, slideStep } from "./slide-frame.ts";

type DialogElement = HTMLElement & { open: boolean; api: { open(): Promise<unknown>; close(): void } };
type ListboxElement = HTMLElement & { value: string | null };

/**
 * How a slide change came about: keys change slides instantly, a click crossfades, `api` is a
 * call from code, and `edit` is a collaborator's edit that removed or moved the slide on screen.
 */
export type SlideNavigation = "key" | "pointer" | "api" | "edit";

export interface SlideChangeDetail {
  readonly index: number;
  readonly slide: Slide;
  readonly via: SlideNavigation;
}

export interface MolatPresentationEventMap {
  /** While open: the slide on screen changed, by a key, a click, a call or a collaborator's edit. */
  slidechange: CustomEvent<SlideChangeDetail>;
  /** The presentation closed. */
  presentationclose: CustomEvent<null>;
}

const SWIPE_DISTANCE = 40;
const HASH_PREFIX = "#slide=";
const INTERACTIVE = "a[href], button, input, select, textarea, [contenteditable]:not([contenteditable=false])";

/**
 * `<molat-presentation>`: shows the document as slides, full screen. Set its `controller` and call
 * `open()`. Headings at `heading-level` (default 1) and horizontal rules start slides; edits from
 * anyone show up live. Keys: arrows, Space, PageUp/PageDown, Home/End, a number then Enter, O for
 * the overview, Escape to leave. With `deep-link`, the URL names the slide (`#slide=<slide id>`).
 * With `presenter-channel="name"`, a `<molat-presenter channel="name">` in another window of the
 * same origin follows the deck and drives it. `notes-type` names the top-level block that holds
 * speaker notes (default "notes"), which the deck never shows. Fires `slidechange` with `{ index, slide, via }` while open,
 * and `presentationclose` when it closes.
 */
export class MolatPresentation extends EditorElement {
  static observedAttributes = ["heading-level", "notes-type", "theme", "presenter-channel"];

  #slides: Slide[] = [];
  #index = 0;
  #doc: Doc | null = null;
  #customBlocks: readonly BlockDefinition[] = [];
  #digits = "";
  #pointer: { x: number; y: number; type: string } | null = null;
  #enteredFullscreen = false;
  #resize: ResizeObserver | null = null;
  #presenter: PresenterChannel | null = null;
  // The ids and titles the overview lists, so an edit elsewhere doesn't rebuild it.
  #overviewTitles: string[] | null = null;
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #parts!: {
    dialog: DialogElement;
    content: HTMLElement;
    stage: HTMLElement;
    slide: HTMLElement;
    body: HTMLElement;
    counter: HTMLElement;
    status: HTMLElement;
    overview: HTMLElement;
    list: ListboxElement;
    blocks: SlideBlocks;
  };

  /** The deck as it is now. */
  get slides(): readonly Slide[] {
    return this.#slides;
  }

  /** The slide on screen, from 0. */
  get index(): number {
    return this.#index;
  }

  /** The app's own blocks (from `defineBlock`), drawn on slides by their elements, as the editor's `viewOptions.customBlocks`. Charts need no entry here. */
  get customBlocks(): readonly BlockDefinition[] {
    return this.#customBlocks;
  }

  set customBlocks(blocks: readonly BlockDefinition[]) {
    this.#customBlocks = blocks;
    if (!this.#parts) return;
    this.#parts.blocks.setCustomBlocks(blocks);
    this.#fit();
  }

  get isOpen(): boolean {
    return this.#parts?.dialog.open ?? false;
  }

  get isOverviewOpen(): boolean {
    return this.#parts ? !this.#parts.overview.hidden : false;
  }

  /** Opens the presentation, at a slide index or slide id if given. */
  open(at?: number | string): void {
    if (!this.#parts) return;
    this.#readDoc();
    if (at !== undefined) this.#index = this.#resolve(at) ?? this.#index;
    this.#index = clamp(this.#index, this.#slides.length);
    void this.#parts.dialog.api.open();
    this.#render("api", true);
    this.#parts.stage.focus({ preventScroll: true });
    const content = this.#parts.content;
    if (this.hasAttribute("fullscreen") && content.ownerDocument.fullscreenEnabled && !content.ownerDocument.fullscreenElement) {
      content.requestFullscreen?.().then(
        () => (this.#enteredFullscreen = true),
        () => {},
      );
    }
  }

  close(): void {
    this.#parts?.dialog.api.close();
  }

  next(via: SlideNavigation = "api"): void {
    this.goTo(this.#index + 1, via);
  }

  previous(via: SlideNavigation = "api"): void {
    this.goTo(this.#index - 1, via);
  }

  /** Shows the slide at `index` (from 0), or the slide with that id. */
  goTo(target: number | string, via: SlideNavigation = "api"): void {
    const index = this.#resolve(target);
    if (index === null) return;
    const next = clamp(index, this.#slides.length);
    if (next === this.#index) return;
    this.#index = next;
    this.#render(via, true);
  }

  showOverview(): void {
    if (!this.#parts || this.#slides.length === 0) return;
    const { overview, stage, slide } = this.#parts;
    slide.removeAttribute("data-entering");
    this.#overviewTitles = null;
    this.#listSlides();
    stage.hidden = true;
    overview.hidden = false;
    const id = this.#slides[this.#index]?.id;
    queueMicrotask(() => this.#overviewItem(id)?.focus({ preventScroll: false }));
  }

  hideOverview(): void {
    if (!this.#parts) return;
    this.#parts.slide.removeAttribute("data-entering");
    this.#parts.overview.hidden = true;
    this.#parts.stage.hidden = false;
    this.#parts.stage.focus({ preventScroll: true });
    this.#fit();
  }

  /**
   * Fills the overview with one item per slide. Rebuilds only when the ids or titles changed, and
   * keeps focus on the item it was on; otherwise only the current-slide mark moves.
   */
  #listSlides(): void {
    if (!this.#parts) return;
    const { list } = this.#parts;
    const titles = this.#slides.map((slide) => `${slide.id}\u0000${slideTitleText(slide)}`);
    const unchanged = this.#overviewTitles !== null && titles.length === this.#overviewTitles.length && titles.every((title, i) => title === this.#overviewTitles![i]);
    if (!unchanged) {
      const focusedId = (list.ownerDocument.activeElement?.closest?.("ui-listbox-item") as HTMLElement | null)?.getAttribute("value") ?? null;
      list.innerHTML = this.#slides
        .map((slide) => {
          const title = escapeHtml(slideTitleText(slide) || `Slide ${slide.index + 1}`);
          return `<ui-listbox-item value="${escapeHtml(slide.id)}" label="${title}"><span class="molat-overview-number" aria-hidden="true">${slide.index + 1}</span><span class="molat-overview-title">${title}</span></ui-listbox-item>`;
        })
        .join("");
      // Nothing selected, so choosing any slide, the current one included, is a change.
      list.value = null;
      this.#overviewTitles = titles;
      if (focusedId !== null) {
        const id = this.#overviewItem(focusedId) ? focusedId : this.#slides[this.#index]?.id;
        queueMicrotask(() => this.#overviewItem(id)?.focus({ preventScroll: true }));
      }
    }
    const currentId = this.#slides[this.#index]?.id;
    for (const item of list.querySelectorAll<HTMLElement>("ui-listbox-item")) {
      const isCurrent = item.getAttribute("value") === currentId;
      item.toggleAttribute("data-current", isCurrent);
      if (isCurrent) item.setAttribute("aria-current", "true");
      else item.removeAttribute("aria-current");
    }
  }

  #overviewItem(id: string | undefined | null): HTMLElement | null {
    if (!this.#parts || id == null) return null;
    for (const item of this.#parts.list.querySelectorAll<HTMLElement>("ui-listbox-item")) {
      if (item.getAttribute("value") === id) return item;
    }
    return null;
  }

  attributeChangedCallback(name: string): void {
    if (name === "presenter-channel" && this.isConnected) this.#connectPresenter();
    if (!this.#parts) return;
    if (name === "theme") {
      this.#parts.content.dataset.theme = this.getAttribute("theme") ?? "light";
      this.#parts.blocks.setTheme(this.getAttribute("theme"));
    }
    if (name === "heading-level" || name === "notes-type") {
      this.#doc = null;
      this.#readDoc();
      this.#render("api", false);
    }
  }

  protected build(): void {
    setMarkup(this, `
      <ui-dialog class="molat-presentation-dialog">
        <ui-dialog-content class="molat-presentation" hidden initial-focus=".molat-stage" aria-label="Presentation" data-theme="${escapeHtml(this.getAttribute("theme") ?? "light")}">
          <div class="molat-stage" tabindex="-1">
            <section class="molat-slide" role="group" aria-roledescription="slide">
              <div class="molat-slide-body"></div>
            </section>
          </div>
          <div class="molat-overview" hidden>
            <ui-listbox class="molat-overview-list" orientation="horizontal" activation="manual" loop="false" aria-label="All slides"></ui-listbox>
          </div>
          <p class="molat-slide-counter" aria-hidden="true"></p>
          <div class="molat-visually-hidden" role="status" aria-live="polite" aria-atomic="true"></div>
        </ui-dialog-content>
      </ui-dialog>
    `);
    const body = this.querySelector<HTMLElement>(".molat-slide-body")!;
    this.#parts = {
      dialog: this.querySelector<DialogElement>("ui-dialog")!,
      content: this.querySelector<HTMLElement>("ui-dialog-content")!,
      stage: this.querySelector<HTMLElement>(".molat-stage")!,
      slide: this.querySelector<HTMLElement>(".molat-slide")!,
      body,
      counter: this.querySelector<HTMLElement>(".molat-slide-counter")!,
      status: this.querySelector<HTMLElement>("[role=status]")!,
      overview: this.querySelector<HTMLElement>(".molat-overview")!,
      list: this.querySelector<ListboxElement>("ui-listbox")!,
      blocks: slideBlocks(body, { customBlocks: this.#customBlocks, theme: this.getAttribute("theme") }),
    };
    const { dialog, content, stage, list } = this.#parts;
    body.addEventListener("click", (event) => this.#followBlockLink(event));

    dialog.addEventListener("openchange", (event) => {
      const detail = (event as CustomEvent).detail as { value: boolean; reason: string };
      if (detail.value) return;
      // Escape steps back out of the overview, or drops a half-typed slide number, before it leaves.
      if (detail.reason === "escape-key" && (this.isOverviewOpen || this.#digits)) {
        event.preventDefault();
        this.#digits = "";
        if (this.isOverviewOpen) this.hideOverview();
        return;
      }
      this.#onClose();
    });
    content.addEventListener("keydown", (event) => this.#onKeyDown(event));
    // O closes the overview before the listbox's typeahead can take it for a slide title.
    content.addEventListener(
      "keydown",
      (event) => {
        if (!this.isOverviewOpen || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key !== "o" && event.key !== "O") return;
        event.preventDefault();
        event.stopPropagation();
        this.hideOverview();
      },
      { capture: true },
    );
    stage.addEventListener("animationend", () => this.#parts.slide.removeAttribute("data-entering"));
    stage.addEventListener("pointerdown", (event) => this.#onPointerDown(event));
    stage.addEventListener("pointerup", (event) => this.#onPointerUp(event));
    list.addEventListener("valuechange", (event) => {
      const value = (event as CustomEvent).detail.value as string | null;
      if (value === null) return;
      this.hideOverview();
      this.goTo(value, "key");
    });
    if (typeof ResizeObserver !== "undefined") this.#resize = new ResizeObserver(() => this.#fit());
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.ownerDocument.addEventListener("fullscreenchange", this.#onFullscreenChange);
    this.ownerDocument.defaultView?.addEventListener("hashchange", this.#onHashChange);
    this.ownerDocument.defaultView?.addEventListener("pagehide", this.#onPageHide);
    this.ownerDocument.defaultView?.addEventListener("pageshow", this.#onPageShow);
    if (this.#parts) {
      this.#resize?.observe(this.#parts.slide);
      // Content that grows after it renders, such as an image that loads late, is fitted again.
      this.#resize?.observe(this.#parts.body);
    }
    this.#connectPresenter();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.ownerDocument.removeEventListener("fullscreenchange", this.#onFullscreenChange);
    this.ownerDocument.defaultView?.removeEventListener("hashchange", this.#onHashChange);
    this.ownerDocument.defaultView?.removeEventListener("pagehide", this.#onPageHide);
    this.ownerDocument.defaultView?.removeEventListener("pageshow", this.#onPageShow);
    this.#resize?.disconnect();
    this.#disconnectPresenter();
  }

  /** Tells presenter windows on the current channel that the deck is gone, then leaves the channel. */
  #disconnectPresenter(): void {
    this.#presenter?.post({ type: "slide", id: null, index: 0, isOpen: false });
    this.#presenter?.close();
    this.#presenter = null;
  }

  // The audience window is closing or navigating away: it can't answer any more.
  readonly #onPageHide = () => this.#presenter?.post({ type: "slide", id: null, index: 0, isOpen: false });

  // Back from the back/forward cache: presenter windows last heard "not presenting", so tell them where the deck is.
  readonly #onPageShow = (event: Event) => {
    if ((event as PageTransitionEvent).persisted) this.#postPosition();
  };

  #connectPresenter(): void {
    this.#disconnectPresenter();
    const name = this.getAttribute("presenter-channel");
    this.#presenter = name ? new PresenterChannel(name, (message) => this.#onPresenterMessage(message)) : null;
    this.#postPosition();
  }

  #onPresenterMessage(message: PresenterMessage): void {
    if (message.type === "hello") this.#postPosition();
    else if (message.type === "go") {
      // The presenter moves the deck only while it is showing; opening it is the speaker's call.
      const before = this.#index;
      if (this.isOpen) this.goTo(message.id, "api");
      // A move that didn't happen (deck closed, unknown id, already there) is answered with where
      // the deck is, so the presenter drops its own guess.
      if (this.#index === before) this.#postPosition(this.isOpen, this.#slides[before]?.id === message.id ? undefined : message.id);
    }
  }

  /** Tells presenter windows where the deck is. */
  #postPosition(isOpen = this.isOpen, declined?: string): void {
    const slide = this.#slides[this.#index];
    const position = { type: "slide", id: slide?.id ?? null, index: this.#index, isOpen } as const;
    this.#presenter?.post(declined === undefined ? position : { ...position, declined });
  }

  readonly #onHashChange = () => this.#followHash();

  readonly #onFullscreenChange = () => {
    if (this.ownerDocument.fullscreenElement || !this.#enteredFullscreen) return;
    this.#enteredFullscreen = false;
    // The browser takes the first Escape to leave full screen: like Escape elsewhere, it steps
    // out of the overview first and leaves the presentation open.
    if (this.isOverviewOpen) this.hideOverview();
    else this.close();
  };

  protected update(_controller: EditorController, change?: EditorChange): void {
    if (change && !change.docChanged) return;
    const previous = this.#slides[this.#index];
    this.#readDoc();
    // Stay on the same slide while others edit around it; if it went away, stay at its place.
    const kept = previous ? this.#slides.findIndex((slide) => slide.id === previous.id) : -1;
    const index = clamp(kept >= 0 ? kept : this.#index, this.#slides.length);
    // A different slide on screen is a change; the same slide at a new place is not.
    const moved = this.#slides[index]?.id !== previous?.id;
    this.#index = index;
    if (!change) this.#followHash();
    if (this.isOverviewOpen) this.#listSlides();
    this.#render("edit", moved && change !== undefined && this.isOpen);
  }

  protected override release(): void {
    this.#doc = null;
  }

  #readDoc(): void {
    const doc = this.controller?.doc;
    if (!doc || doc === this.#doc) return;
    this.#doc = doc;
    this.#slides = toSlides(withContentsWritten(withSuggestionsResolved(doc, "original")), { headingLevel: headingLevel(this), notesType: notesType(this) });
  }

  /** A link to a block of the document, as in a table of contents, goes to the slide that shows it. */
  #followBlockLink(event: MouseEvent): void {
    const href = (event.target as Element | null)?.closest?.("a[href]")?.getAttribute("href");
    if (!href?.startsWith("#") || !this.#doc) return;
    let id = href.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      // Not percent-encoded: the id as it is.
    }
    for (let place = findPlace(this.#doc, id); place?.parentId != null; place = findPlace(this.#doc, id)) id = place.parentId;
    const index = this.#slides.findIndex((slide) => slide.blockIds.includes(id));
    if (index === -1) return;
    event.preventDefault();
    this.goTo(index, "pointer");
  }

  /** A slide index for an index or a slide id, or null if there is no such slide. */
  #resolve(target: number | string): number | null {
    if (typeof target === "number") return Number.isFinite(target) ? Math.trunc(target) : null;
    const index = this.#slides.findIndex((slide) => slide.id === target);
    return index >= 0 ? index : null;
  }

  #render(via: SlideNavigation, announce: boolean): void {
    if (!this.#parts) return;
    const { slide: section, blocks, counter, status } = this.#parts;
    const slide = this.#slides[this.#index];
    const total = this.#slides.length;
    if (!slide) {
      blocks.update([], { blocks: [] });
      section.setAttribute("aria-label", "No slides");
      counter.textContent = "";
      if (announce) status.textContent = "Nothing to present";
      return;
    }
    blocks.update(slide.title ? [slide.title, ...slide.body] : slide.body, this.#doc ?? { blocks: [] });
    const title = slideTitleText(slide);
    const label = `Slide ${this.#index + 1} of ${total}${title ? `: ${title}` : ""}`;
    section.setAttribute("aria-label", label);
    section.dataset.slideId = slide.id;
    section.classList.toggle("molat-slide-media", !slide.title && slide.body.length === 1 && slide.body[0]!.type === "image");
    counter.textContent = `${this.#index + 1} / ${total}`;
    if (announce) {
      status.textContent = label;
      // Keys change slides instantly; only a click or a tap crossfades.
      if (via === "pointer") {
        section.removeAttribute("data-entering");
        void section.offsetWidth;
        section.setAttribute("data-entering", "");
      } else {
        section.removeAttribute("data-entering");
      }
      this.#writeHash(slide);
      this.#postPosition();
      this.dispatchEvent(new CustomEvent<SlideChangeDetail>("slidechange", { detail: { index: this.#index, slide, via } }));
    }
    this.#fit();
  }

  /** Scales the slide's content down until it fits the 16:9 frame. */
  #fit(): void {
    if (this.#parts) fitSlide(this.#parts.slide, this.#parts.body);
  }

  #onKeyDown(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    // The listbox moves through the slides and picks one; O is taken in the capture phase.
    if (this.isOverviewOpen) return;
    const key = event.key;
    // Enter and Space on a link or control in a slide belong to it.
    if ((key === "Enter" || key === " ") && (event.target as Element | null)?.closest?.(INTERACTIVE)) return;
    const step = slideStep(event);
    let handled = true;
    if (/^[0-9]$/.test(key)) {
      this.#digits = (this.#digits + key).slice(-6);
    } else if (key === "Enter" && this.#digits) {
      const number = Number(this.#digits);
      this.#digits = "";
      this.goTo(number - 1, "key");
    } else if (step) {
      this.#digits = "";
      if (step === "next") this.next("key");
      else if (step === "previous") this.previous("key");
      else this.goTo(step === "first" ? 0 : this.#slides.length - 1, "key");
    } else if (key === "o" || key === "O") {
      this.#digits = "";
      this.showOverview();
    } else {
      handled = false;
    }
    if (handled) event.preventDefault();
  }

  #onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    this.#pointer = { x: event.clientX, y: event.clientY, type: event.pointerType };
  }

  #onPointerUp(event: PointerEvent): void {
    const start = this.#pointer;
    this.#pointer = null;
    if (!start || !this.#parts) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) >= SWIPE_DISTANCE && Math.abs(dx) > Math.abs(dy)) {
      // A swipe: content follows the finger, so a swipe left shows the next slide.
      if (dx < 0) this.next("pointer");
      else this.previous("pointer");
      return;
    }
    if (Math.abs(dx) > 8 || Math.abs(dy) > 8) return; // A drag, such as selecting text.
    if ((event.target as Element | null)?.closest?.("a[href]")) return; // Let links work.
    const rect = this.#parts.stage.getBoundingClientRect();
    if (rect.width > 0 && event.clientX < rect.left + rect.width / 3) this.previous("pointer");
    else this.next("pointer");
  }

  #onClose(): void {
    this.#digits = "";
    if (this.#parts && !this.#parts.overview.hidden) {
      this.#parts.overview.hidden = true;
      this.#parts.stage.hidden = false;
    }
    const doc = this.ownerDocument;
    if (this.#enteredFullscreen && doc.fullscreenElement) void doc.exitFullscreen?.().catch(() => {});
    this.#enteredFullscreen = false;
    if (this.hasAttribute("deep-link") && doc.defaultView?.location.hash.startsWith(HASH_PREFIX)) {
      const { pathname, search } = doc.defaultView.location;
      doc.defaultView.history.replaceState(doc.defaultView.history.state, "", pathname + search);
    }
    this.#postPosition(false); // The dialog still reads as open while it closes.
    this.dispatchEvent(new CustomEvent("presentationclose"));
  }

  #writeHash(slide: Slide): void {
    const win = this.ownerDocument.defaultView;
    if (!this.hasAttribute("deep-link") || !win || !this.isOpen) return;
    const hash = HASH_PREFIX + encodeURIComponent(slide.id);
    if (win.location.hash !== hash) win.history.replaceState(win.history.state, "", hash);
  }

  /** With `deep-link`, opens at the slide the URL names. */
  #followHash(): void {
    const win = this.ownerDocument.defaultView;
    if (!this.hasAttribute("deep-link") || !win?.location.hash.startsWith(HASH_PREFIX)) return;
    let id: string;
    try {
      id = decodeURIComponent(win.location.hash.slice(HASH_PREFIX.length));
    } catch {
      return;
    }
    const index = this.#resolve(id);
    if (index === null) return;
    if (this.isOpen) this.goTo(index, "api");
    else this.open(index);
  }
}

export interface MolatPresentation {
  addEventListener<K extends keyof MolatPresentationEventMap>(type: K, listener: (this: MolatPresentation, event: MolatPresentationEventMap[K]) => unknown, options?: boolean | AddEventListenerOptions): void;
  addEventListener<K extends keyof HTMLElementEventMap>(type: K, listener: (this: MolatPresentation, event: HTMLElementEventMap[K]) => unknown, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void;
  removeEventListener<K extends keyof MolatPresentationEventMap>(type: K, listener: (this: MolatPresentation, event: MolatPresentationEventMap[K]) => unknown, options?: boolean | EventListenerOptions): void;
  removeEventListener<K extends keyof HTMLElementEventMap>(type: K, listener: (this: MolatPresentation, event: HTMLElementEventMap[K]) => unknown, options?: boolean | EventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void;
}

define("molat-presentation", MolatPresentation);

declare global {
  interface HTMLElementTagNameMap {
    "molat-presentation": MolatPresentation;
  }
}
