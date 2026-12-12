import type { Doc, EditorChange, EditorController } from "@molat/engine";
import { mountView, type EditorView, type ViewOptions } from "@molat/view";
import { define } from "./editor-element.ts";

// On the server there is no HTMLElement; the class still loads and nothing registers.
const ElementBase = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

/** How long the document must stay unchanged before `molat-doc-change` fires, by default. */
export const DEFAULT_DOC_CHANGE_DELAY = 300;

/** Labels set on `<molat-editor>` that belong on the text box inside it. */
const SURFACE_LABELS = ["aria-label", "aria-labelledby", "aria-describedby"];

export interface MolatEditorEventMap {
  /** After every applied transaction: typing, commands, remote and agent edits. */
  "molat-change": CustomEvent<EditorChange>;
  /** Once the document has stopped changing for `docChangeDelay` ms, and when the view unmounts with a change pending. */
  "molat-doc-change": CustomEvent<{ readonly doc: Doc }>;
}

/**
 * `<molat-editor>`: the editable document. Give it a `controller` and it renders the controller's
 * document into a text box inside itself with @molat/view, then reports changes as DOM events.
 * The element's own attributes stay with whoever renders it (a framework, a template).
 */
export class MolatEditor extends ElementBase {
  static readonly observedAttributes = SURFACE_LABELS;

  #controller: EditorController | null = null;
  #viewOptions: ViewOptions = {};
  #view: EditorView | null = null;
  #unsubscribe: (() => void) | null = null;
  #docChangeTimer: ReturnType<typeof setTimeout> | undefined;
  #docChangeDelay = DEFAULT_DOC_CHANGE_DELAY;

  get controller(): EditorController | null {
    return this.#controller;
  }

  set controller(controller: EditorController | null) {
    if (controller === this.#controller) return;
    this.#unmount();
    this.#controller = controller;
    if (this.isConnected) this.#mount();
  }

  /** Read when the view mounts (a new controller, or joining the page); later changes wait for the next mount. */
  get viewOptions(): ViewOptions {
    return this.#viewOptions;
  }

  set viewOptions(options: ViewOptions) {
    this.#viewOptions = options;
  }

  /** Milliseconds the document must stay unchanged before `molat-doc-change`. Attribute: `doc-change-delay`. */
  get docChangeDelay(): number {
    const fromAttribute = Number(this.getAttribute("doc-change-delay") ?? Number.NaN);
    return Number.isFinite(fromAttribute) && fromAttribute >= 0 ? fromAttribute : this.#docChangeDelay;
  }

  set docChangeDelay(delay: number) {
    this.#docChangeDelay = Number.isFinite(delay) && delay >= 0 ? delay : DEFAULT_DOC_CHANGE_DELAY;
  }

  /** The mounted view, or null while there's no controller or the element is out of the page. */
  get view(): EditorView | null {
    return this.#view;
  }

  connectedCallback(): void {
    this.#mount();
  }

  disconnectedCallback(): void {
    this.#unmount();
  }

  attributeChangedCallback(name: string, _old: string | null, value: string | null): void {
    const surface = this.#view?.dom;
    if (!surface) return;
    if (value === null) surface.removeAttribute(name);
    else surface.setAttribute(name, value);
  }

  #mount(): void {
    const controller = this.#controller;
    if (!controller || this.#view) return;
    const surface = this.ownerDocument.createElement("div");
    surface.className = "molat-editor-surface";
    for (const name of SURFACE_LABELS) {
      const value = this.getAttribute(name);
      if (value !== null) surface.setAttribute(name, value);
    }
    this.replaceChildren(surface);
    this.#view = mountView(surface, controller, this.#viewOptions);
    this.#unsubscribe = controller.subscribe((change) => this.#onChange(change));
  }

  #unmount(): void {
    if (!this.#view) return;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#view.destroy();
    this.#view.dom.remove();
    this.#view = null;
    if (this.#docChangeTimer !== undefined) this.#reportDoc();
  }

  #onChange(change: EditorChange): void {
    this.dispatchEvent(new CustomEvent("molat-change", { detail: change }));
    if (!change.docChanged) return;
    clearTimeout(this.#docChangeTimer);
    this.#docChangeTimer = setTimeout(() => this.#reportDoc(), this.docChangeDelay);
  }

  #reportDoc(): void {
    clearTimeout(this.#docChangeTimer);
    this.#docChangeTimer = undefined;
    const doc = this.#controller?.doc;
    if (doc) this.dispatchEvent(new CustomEvent("molat-doc-change", { detail: { doc } }));
  }
}

export interface MolatEditor {
  addEventListener<K extends keyof MolatEditorEventMap>(type: K, listener: (this: MolatEditor, event: MolatEditorEventMap[K]) => unknown, options?: boolean | AddEventListenerOptions): void;
  addEventListener<K extends keyof HTMLElementEventMap>(type: K, listener: (this: MolatEditor, event: HTMLElementEventMap[K]) => unknown, options?: boolean | AddEventListenerOptions): void;
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void;
  removeEventListener<K extends keyof MolatEditorEventMap>(type: K, listener: (this: MolatEditor, event: MolatEditorEventMap[K]) => unknown, options?: boolean | EventListenerOptions): void;
  removeEventListener<K extends keyof HTMLElementEventMap>(type: K, listener: (this: MolatEditor, event: HTMLElementEventMap[K]) => unknown, options?: boolean | EventListenerOptions): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void;
}

define("molat-editor", MolatEditor);

declare global {
  interface HTMLElementTagNameMap {
    "molat-editor": MolatEditor;
  }
}
