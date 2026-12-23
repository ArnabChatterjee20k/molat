import { withContentsWritten, withSuggestionsResolved } from "@molat/engine";
import type { Block, BlockDefinition, Doc, EditorChange, EditorController } from "@molat/engine";
import { slideTitleText, toSlides, type Slide } from "@molat/present";
import { define, EditorElement, setMarkup } from "./editor-element.ts";
import { escapeHtml } from "./formatting.ts";
import { PresenterChannel, type PresenterMessage } from "./presenter-channel.ts";
import { slideBlocks, type SlideBlocks } from "./slide-blocks.ts";
import { isKeyOfControl } from "./slide-controls.ts";
import { clampIndex, fitSlide, headingLevel, notesType, slideStep } from "./slide-frame.ts";
import { linkedSlide } from "./slide-link.ts";

/** How long the presenter window trusts its own move over what the deck last said. */
const PENDING_MS = 1000;
const TICK_MS = 250;

/** What the presenter window knows about the deck on the audience screen. */
export type AudienceState = "unknown" | "showing" | "closed";

interface Frame {
  readonly slide: HTMLElement;
  readonly body: HTMLElement;
  readonly blocks: SlideBlocks;
}

/**
 * `<molat-presenter channel="name">`: the speaker's view of a deck shown by
 * `<molat-presentation presenter-channel="name">` in another window of the same origin. Shows the
 * current and next slide, the current slide's notes and a timer, and moves the deck with the same
 * keys. Give it a controller for the same document; only the position in the deck is shared.
 */
export class MolatPresenter extends EditorElement {
  static observedAttributes = ["channel", "heading-level", "notes-type", "theme"];

  #slides: Slide[] = [];
  #index = 0;
  #doc: Doc | null = null;
  #customBlocks: readonly BlockDefinition[] = [];
  #channel: PresenterChannel | null = null;
  #audience: AudienceState = "unknown";
  /** A move made here that the deck hasn't confirmed yet, so older news from the deck doesn't undo it. */
  #pending: { id: string; until: number } | null = null;
  #elapsedBefore = 0;
  #startedAt: number | null = null;
  #tick: ReturnType<typeof setInterval> | null = null;
  #resize: ResizeObserver | null = null;
  #parts!: {
    root: HTMLElement;
    position: HTMLElement;
    audience: HTMLElement;
    clock: HTMLElement;
    toggle: HTMLButtonElement;
    current: Frame;
    next: Frame;
    nextEmpty: HTMLElement;
    notes: SlideBlocks;
    notesEmpty: HTMLElement;
  };

  get slides(): readonly Slide[] {
    return this.#slides;
  }

  get index(): number {
    return this.#index;
  }

  get audience(): AudienceState {
    return this.#audience;
  }

  /** The app's own blocks (from `defineBlock`), drawn on slides by their elements, as the editor's `viewOptions.customBlocks`. Charts need no entry here. */
  get customBlocks(): readonly BlockDefinition[] {
    return this.#customBlocks;
  }

  set customBlocks(blocks: readonly BlockDefinition[]) {
    this.#customBlocks = blocks;
    if (!this.#parts) return;
    for (const shown of [this.#parts.current.blocks, this.#parts.next.blocks, this.#parts.notes]) shown.setCustomBlocks(blocks);
    this.#fit();
  }

  /** Time on the timer, in milliseconds. */
  get elapsed(): number {
    return this.#elapsedBefore + (this.#startedAt === null ? 0 : Date.now() - this.#startedAt);
  }

  get isTimerRunning(): boolean {
    return this.#startedAt !== null;
  }

  next(): void {
    this.goTo(this.#index + 1);
  }

  previous(): void {
    this.goTo(this.#index - 1);
  }

  /** Shows the slide at `index` (from 0), or the slide with that id, here and on the audience screen. */
  goTo(target: number | string): void {
    const index = typeof target === "number" ? (Number.isFinite(target) ? Math.trunc(target) : -1) : this.#slides.findIndex((slide) => slide.id === target);
    if (index < 0 && typeof target === "string") return;
    const next = clampIndex(index, this.#slides.length);
    const slide = this.#slides[next];
    if (!slide || next === this.#index) return;
    this.#index = next;
    this.#pending = { id: slide.id, until: Date.now() + PENDING_MS };
    this.#channel?.post({ type: "go", id: slide.id });
    this.startTimer();
    this.#render();
  }

  startTimer(): void {
    if (this.#startedAt !== null) return;
    this.#startedAt = Date.now();
    this.#syncTick();
    this.#renderClock();
  }

  pauseTimer(): void {
    if (this.#startedAt === null) return;
    this.#elapsedBefore = this.elapsed;
    this.#startedAt = null;
    this.#syncTick();
    this.#renderClock();
  }

  resetTimer(): void {
    this.#elapsedBefore = 0;
    if (this.#startedAt !== null) this.#startedAt = Date.now();
    this.#renderClock();
  }

  attributeChangedCallback(name: string): void {
    if (name === "channel" && this.isConnected) this.#connectChannel();
    if (!this.#parts) return;
    if (name === "theme") {
      this.#parts.root.dataset.theme = this.getAttribute("theme") ?? "light";
      for (const shown of [this.#parts.current.blocks, this.#parts.next.blocks]) shown.setTheme(this.getAttribute("theme"));
    }
    if (name === "heading-level" || name === "notes-type") {
      this.#doc = null;
      this.#readDoc();
      this.#render();
    }
  }

  protected build(): void {
    const frame = (label: string, extra = "") => `
      <section class="molat-presenter-${label.toLowerCase().replace(" ", "-")}" aria-label="${label}">
        <h2 class="molat-presenter-heading">${label}</h2>
        <div class="molat-presenter-frame">
          <div class="molat-slide"><div class="molat-slide-body"></div></div>
          ${extra}
        </div>
      </section>`;
    setMarkup(this, `
      <div class="molat-presenter" data-theme="${escapeHtml(this.getAttribute("theme") ?? "light")}">
        <header class="molat-presenter-bar">
          <p class="molat-presenter-position" role="status" aria-live="polite" aria-atomic="true"></p>
          <p class="molat-presenter-audience"></p>
          <div class="molat-presenter-timer" role="group" aria-label="Timer">
            <span class="molat-presenter-clock" role="timer" aria-label="Elapsed time">0:00</span>
            <button type="button" class="molat-button" data-timer="toggle">Start</button>
            <button type="button" class="molat-button" data-timer="reset">Reset</button>
          </div>
        </header>
        ${frame("Current slide")}
        ${frame("Next slide", '<p class="molat-presenter-empty" hidden>End of the deck</p>')}
        <section class="molat-presenter-notes" aria-label="Notes">
          <h2 class="molat-presenter-heading">Notes</h2>
          <div class="molat-presenter-notes-body"></div>
          <p class="molat-presenter-empty" hidden>No notes for this slide</p>
        </section>
        <nav class="molat-presenter-nav" aria-label="Slides">
          <button type="button" class="molat-button" data-step="previous">Previous</button>
          <button type="button" class="molat-button" data-step="next">Next</button>
        </nav>
      </div>
    `);
    const frameParts = (section: string): Frame => {
      const slide = this.querySelector<HTMLElement>(`.molat-presenter-${section} .molat-slide`)!;
      const body = slide.querySelector<HTMLElement>(".molat-slide-body")!;
      return { slide, body, blocks: slideBlocks(body, { customBlocks: this.#customBlocks, theme: this.getAttribute("theme") }) };
    };
    const notesBody = this.querySelector<HTMLElement>(".molat-presenter-notes-body")!;
    this.#parts = {
      root: this.querySelector<HTMLElement>(".molat-presenter")!,
      position: this.querySelector<HTMLElement>(".molat-presenter-position")!,
      audience: this.querySelector<HTMLElement>(".molat-presenter-audience")!,
      clock: this.querySelector<HTMLElement>(".molat-presenter-clock")!,
      toggle: this.querySelector<HTMLButtonElement>('[data-timer="toggle"]')!,
      current: frameParts("current-slide"),
      next: frameParts("next-slide"),
      nextEmpty: this.querySelector<HTMLElement>(".molat-presenter-next-slide .molat-presenter-empty")!,
      // A notes block shows as a plain group; its children render as usual.
      notes: slideBlocks(notesBody, { customBlocks: this.#customBlocks, theme: "dark", blocks: { notes: (_block, doc) => ({ dom: doc.createElement("div") }) } }),
      notesEmpty: this.querySelector<HTMLElement>(".molat-presenter-notes .molat-presenter-empty")!,
    };
    this.#parts.root.addEventListener("click", (event) => {
      const index = this.#doc ? linkedSlide(event, this.#doc, this.#slides) : null;
      if (index === null) return;
      event.preventDefault();
      this.goTo(index);
    });
    this.querySelector('[data-step="previous"]')!.addEventListener("click", () => this.previous());
    this.querySelector('[data-step="next"]')!.addEventListener("click", () => this.next());
    this.#parts.toggle.addEventListener("click", () => (this.isTimerRunning ? this.pauseTimer() : this.startTimer()));
    this.querySelector('[data-timer="reset"]')!.addEventListener("click", () => this.resetTimer());
    if (typeof ResizeObserver !== "undefined") this.#resize = new ResizeObserver(() => this.#fit());
    this.#watchSize();
    this.#renderAudience();
    this.#renderClock();
  }

  override connectedCallback(): void {
    super.connectedCallback();
    // The presenter view is the speaker's whole window, so it takes the page's slide keys.
    this.ownerDocument.addEventListener("keydown", this.#onKeyDown);
    this.#watchSize();
    this.#connectChannel();
    this.#syncTick();
  }

  #watchSize(): void {
    if (!this.#parts) return;
    // The frames, and the content in them, which can grow late (an image that loads afterwards).
    for (const frame of [this.#parts.current, this.#parts.next]) {
      this.#resize?.observe(frame.slide);
      this.#resize?.observe(frame.body);
    }
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.ownerDocument.removeEventListener("keydown", this.#onKeyDown);
    this.#resize?.disconnect();
    this.#channel?.close();
    this.#channel = null;
    this.#syncTick();
  }

  protected update(_controller: EditorController, change?: EditorChange): void {
    if (change && !change.docChanged) return;
    const previous = this.#slides[this.#index];
    this.#readDoc();
    const kept = previous ? this.#slides.findIndex((slide) => slide.id === previous.id) : -1;
    this.#index = clampIndex(kept >= 0 ? kept : this.#index, this.#slides.length);
    this.#render();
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

  #connectChannel(): void {
    this.#channel?.close();
    const name = this.getAttribute("channel");
    this.#channel = name ? new PresenterChannel(name, (message) => this.#onMessage(message)) : null;
    this.#audience = "unknown";
    this.#renderAudience();
    this.#channel?.post({ type: "hello" });
  }

  #onMessage(message: PresenterMessage): void {
    if (message.type !== "slide") return;
    this.#audience = message.isOpen ? "showing" : "closed";
    this.#renderAudience();
    if (!message.isOpen || message.id === null) return;
    // The deck started: the talk has begun.
    this.startTimer();
    const pending = this.#pending;
    // The deck's answer to our own move, if it declined it, settles that move at once.
    if (pending && pending.id !== message.id && message.declined !== pending.id && Date.now() < pending.until) return;
    this.#pending = null;
    const index = this.#slides.findIndex((slide) => slide.id === message.id);
    const next = index >= 0 ? index : clampIndex(message.index, this.#slides.length);
    if (next === this.#index || !this.#slides[next]) return;
    this.#index = next;
    this.#render();
  }

  readonly #onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    // Fields and editors keep their own keys. Buttons and links keep only Enter and Space, so a
    // clicker's arrows and PageDown still move the deck after Start or Next was clicked.
    if (isKeyOfControl(event)) return;
    const step = slideStep(event);
    if (!step) return;
    event.preventDefault();
    if (step === "next") this.next();
    else if (step === "previous") this.previous();
    else this.goTo(step === "first" ? 0 : this.#slides.length - 1);
  };

  #render(): void {
    if (!this.#parts) return;
    const { position, current, next, nextEmpty, notes, notesEmpty } = this.#parts;
    const slide = this.#slides[this.#index];
    const following = this.#slides[this.#index + 1];
    const total = this.#slides.length;
    const doc = this.#doc ?? { blocks: [] };
    current.blocks.update(slide ? onScreen(slide) : [], doc);
    next.blocks.update(following ? onScreen(following) : [], doc);
    next.slide.hidden = !following;
    nextEmpty.hidden = !!following || !slide;
    notes.update(slide ? slide.notes : [], doc);
    notesEmpty.hidden = !slide || slide.notes.length > 0;
    if (slide) {
      const title = slideTitleText(slide);
      position.textContent = `Slide ${this.#index + 1} of ${total}${title ? `: ${title}` : ""}`;
      current.slide.dataset.slideId = slide.id;
    } else {
      position.textContent = "No slides";
    }
    this.#fit();
  }

  #fit(): void {
    if (!this.#parts) return;
    fitSlide(this.#parts.current.slide, this.#parts.current.body);
    fitSlide(this.#parts.next.slide, this.#parts.next.body);
  }

  #renderAudience(): void {
    if (!this.#parts) return;
    const text = { unknown: "Audience screen: not connected", showing: "Audience screen: presenting", closed: "Audience screen: not presenting" }[this.#audience];
    this.#parts.audience.textContent = text;
    this.#parts.audience.dataset.audience = this.#audience;
  }

  #renderClock(): void {
    if (!this.#parts) return;
    this.#parts.clock.textContent = formatElapsed(this.elapsed);
    this.#parts.toggle.textContent = this.isTimerRunning ? "Pause" : this.elapsed > 0 ? "Resume" : "Start";
  }

  /** Ticks the clock only while it runs and the element is on the page. */
  #syncTick(): void {
    const shouldTick = this.#startedAt !== null && this.isConnected;
    if (shouldTick && !this.#tick) this.#tick = setInterval(() => this.#renderClock(), TICK_MS);
    if (!shouldTick && this.#tick) {
      clearInterval(this.#tick);
      this.#tick = null;
    }
  }
}

function onScreen(slide: Slide): Block[] {
  return slide.title ? [slide.title, ...slide.body] : [...slide.body];
}

/** `m:ss`, or `h:mm:ss` from an hour on. */
export function formatElapsed(ms: number): string {
  const seconds = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

define("molat-presenter", MolatPresenter);

declare global {
  interface HTMLElementTagNameMap {
    "molat-presenter": MolatPresenter;
  }
}
