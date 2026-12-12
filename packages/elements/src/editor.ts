import { createEditor, type Doc, type EditorChange, type EditorController, type Schema } from "@molat/engine";
import { mountView, type EditorView, type ViewOptions } from "@molat/view";
import { adoptEarlyProperties, define } from "./editor-element.ts";

// On the server there is no HTMLElement; the class still loads and nothing registers.
const ElementBase = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

/** How long the document must stay unchanged before `molat-doc-change` fires, by default. */
export const DEFAULT_DOC_CHANGE_DELAY = 300;

/** The longest `value` the element parses, in characters (JSON from a page or a server is untrusted). */
export const MAX_VALUE_LENGTH = 4 * 1024 * 1024;

/** Labels set on `<molat-editor>` that belong on the text box inside it. */
const SURFACE_LABELS = ["aria-label", "aria-labelledby", "aria-describedby"];

function validDelay(delay: number | null | undefined): number | undefined {
  return typeof delay === "number" && Number.isFinite(delay) && delay >= 0 ? delay : undefined;
}

/** Whether two JSON-like values hold the same content. Iterative, and stops at the first difference. */
function hasSameContent(a: unknown, b: unknown): boolean {
  const pending: [unknown, unknown][] = [[a, b]];
  while (pending.length > 0) {
    const [x, y] = pending.pop()!;
    if (x === y) continue;
    if (typeof x !== "object" || typeof y !== "object" || x === null || y === null) return false;
    if (Array.isArray(x) !== Array.isArray(y)) return false;
    const keys = Object.keys(x);
    if (keys.length !== Object.keys(y).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(y, key)) return false;
      pending.push([(x as Record<string, unknown>)[key], (y as Record<string, unknown>)[key]]);
    }
  }
  return true;
}

/** A document the own editor was asked to show: from `doc` (value null) or from `value`. */
interface LoadRequest {
  readonly doc: Doc | undefined;
  readonly value: string | null;
  isLoaded: boolean;
  /** The document shown when it failed: a retry is safe while that's still shown. */
  readonly failedOver: Doc | null;
}

export interface MolatEditorEventMap {
  /** After every applied transaction: typing, commands, remote and agent edits. */
  "molat-change": CustomEvent<EditorChange>;
  /** Once the document has stopped changing for `docChangeDelay` ms, and when the view unmounts (leaving the page, a new controller) with a change pending; loading a new document drops it. */
  "molat-doc-change": CustomEvent<{ readonly doc: Doc }>;
  /** A `doc` or `value` it couldn't load; it keeps showing what it showed. Codes: invalid_value, too_large, and the engine's (schema_violation, too_deep, …). */
  "molat-error": CustomEvent<{ readonly code: string; readonly message: string }>;
}

/**
 * `<molat-editor>`: the editable document. It renders a controller's document into a text box
 * inside itself with @molat/view, then reports changes as DOM events. The controller is the one
 * you set, or else its own editor (with history), made from `doc` or `value` (with neither, it
 * shows nothing). A document set before the element first joins the page loads when it does.
 * The element's own attributes stay with whoever renders it (a framework, a template).
 */
export class MolatEditor extends ElementBase {
  static readonly observedAttributes = [...SURFACE_LABELS, "value"];

  /** Set through `controller`; wins over the element's own editor. */
  #explicitController: EditorController | null = null;
  /** The element's own editor, made from `doc`, `value` or nothing. */
  #ownController: EditorController | null = null;
  /** The controller the view shows (or will, once the element is in the page). */
  #controller: EditorController | null = null;
  #schema: Schema | undefined;
  /** The last document this element reported: when a host sets it back as `doc`, nothing changes. */
  #lastReportedDoc: Doc | null = null;
  /** The last `doc` object set: a host re-rendering with the same object doesn't reset the edits. */
  #lastDocSet: Doc | null = null;
  #lastValue: string | null = null;
  /**
   * What the own editor was last asked to show, so a new schema can load it again: whether it loaded,
   * and if not, the document shown when it failed (a retry is safe while that's still shown).
   */
  #source: LoadRequest | null = null;
  /** The last document the own editor loaded, to move it to a new schema when a failed one still fails. */
  #loadedSource: LoadRequest | null = null;
  /** The own editor's document when it was made: while it's unchanged, a new schema reloads the source. */
  #ownInitialDoc: Doc | null = null;
  /** Whether the element has joined a page: until then, `doc` and `value` wait for `schema`. */
  #hasConnected = false;
  /** The last `doc` or `value` set before the element first joined the page. */
  #sourceBeforeConnect: { readonly doc: Doc } | { readonly value: string } | null = null;
  #viewOptions: ViewOptions = {};
  #view: EditorView | null = null;
  /** The document the view was mounted in: its listeners and styles live there. */
  #mountedIn: Document | null = null;
  #unsubscribe: (() => void) | null = null;
  #docChangeTimer: ReturnType<typeof setTimeout> | undefined;
  #docChangeDelay: number | undefined;

  /**
   * The controller in use: the one you set, or else the element's own editor (once it has a `doc` or
   * `value`), or null. Set one to show it; set null to go back to the element's own editor, which keeps
   * its document meanwhile. The own editor is a new object after each new `doc`, `value` or `schema`.
   */
  get controller(): EditorController | null {
    return this.#explicitController ?? this.#ownController;
  }

  set controller(controller: EditorController | null) {
    this.#explicitController = controller ?? null;
    this.#show();
  }

  /**
   * The document shown. Setting one gives the element's own editor that document, with a new
   * history; it shows once no explicit `controller` is set. The document this element last
   * reported in `molat-doc-change`, or a copy of it, is ignored, so feeding reports back doesn't reset the caret.
   * null and undefined are ignored. A document that isn't valid fires `molat-error`.
   */
  get doc(): Doc | null {
    return this.controller?.doc ?? null;
  }

  set doc(doc: Doc | null | undefined) {
    if (doc == null) return;
    if (!this.#hasConnected) {
      this.#sourceBeforeConnect = { doc };
      return;
    }
    if (typeof doc !== "object") {
      this.#fail("invalid_value", "A doc is a Molat document: { blocks: [...] }.");
      return;
    }
    const isSameObject = doc === this.#lastDocSet;
    this.#lastDocSet = doc;
    if (isSameObject || doc === this.#ownController?.doc || doc === this.#lastReportedDoc) return;
    // Recorded again below once it loads: a document that failed can be set again to retry.
    this.#lastDocSet = null;
    // Vue's ref() and Svelte's $state hand back a proxied copy: the same content is nothing to load.
    const own = this.#ownController?.doc;
    try {
      if (own && (hasSameContent(doc, own) || (this.#lastReportedDoc && hasSameContent(doc, this.#lastReportedDoc)))) {
        this.#lastDocSet = doc;
        return;
      }
    } catch {
      this.#fail("invalid_value", "A doc is a Molat document: { blocks: [...] }.");
      return;
    }
    this.#loadOwnDoc({ doc, value: null });
  }

  /**
   * The document as Molat JSON. Setting it (or the `value` attribute) loads it like `doc`; an empty
   * string is an empty document. At most MAX_VALUE_LENGTH characters.
   */
  get value(): string {
    const doc = this.doc;
    return doc ? JSON.stringify(doc) : "";
  }

  set value(value: string | null | undefined) {
    if (value == null) return;
    if (!this.#hasConnected) {
      this.#sourceBeforeConnect = { value };
      return;
    }
    if (value === this.#lastValue) return;
    if (value.length > MAX_VALUE_LENGTH) {
      this.#fail("too_large", `A value is at most ${MAX_VALUE_LENGTH} characters.`);
      return;
    }
    // Its own document, or the last one it reported, coming back: nothing to load.
    const isEcho =
      (this.#ownController !== null && value === JSON.stringify(this.#ownController.doc)) ||
      (this.#lastReportedDoc !== null && value === JSON.stringify(this.#lastReportedDoc));
    if (isEcho) {
      this.#lastValue = value;
      return;
    }
    let doc: unknown;
    try {
      doc = value === "" ? undefined : JSON.parse(value);
    } catch {
      doc = null;
    }
    if (doc !== undefined && (typeof doc !== "object" || doc === null || Array.isArray(doc))) {
      this.#fail("invalid_value", "A value is a Molat JSON document: { \"blocks\": [...] }.");
      return;
    }
    this.#loadOwnDoc({ doc: doc as Doc | undefined, value });
  }

  /**
   * The schema for the element's own editor. Read when that editor is made (a new `doc` or `value`);
   * the last document asked for is loaded again with the new schema while the editor is unedited, or
   * when it failed to load and nothing was typed since.
   */
  get schema(): Schema | undefined {
    return this.#schema;
  }

  set schema(schema: Schema | undefined) {
    if (schema === this.#schema) return;
    this.#schema = schema;
    const source = this.#source;
    if (!source) return;
    const shown = this.#ownController?.doc ?? null;
    const isUnedited = shown === null || shown === this.#ownInitialDoc;
    // A failed document, with no edits since it failed (a host sets doc, then the schema it needs).
    const isRetryable = !source.isLoaded && shown === source.failedOver;
    if (!isUnedited && !isRetryable) return; // the user's edits win; the schema waits for the next document
    const loaded = this.#loadedSource;
    if (this.#loadOwnDoc(source) || !isUnedited || loaded === null || loaded.doc === source.doc) return;
    // Still failing: move what is shown to the new schema, and keep the failed document for the next one.
    if (this.#loadOwnDoc(loaded)) this.#source = { ...source, failedOver: this.#ownController!.doc };
  }

  /** Read when the view mounts (a new controller, or joining the page); later changes wait for the next mount. */
  get viewOptions(): ViewOptions {
    return this.#viewOptions;
  }

  set viewOptions(options: ViewOptions) {
    this.#viewOptions = options;
  }

  /**
   * Milliseconds the document must stay unchanged before `molat-doc-change`. Attribute:
   * `doc-change-delay`; a value set on the property wins over the attribute.
   */
  get docChangeDelay(): number {
    if (this.#docChangeDelay !== undefined) return this.#docChangeDelay;
    return validDelay(Number(this.getAttribute("doc-change-delay") ?? Number.NaN)) ?? DEFAULT_DOC_CHANGE_DELAY;
  }

  /** Anything but a finite, non-negative number goes back to the attribute or the default. */
  set docChangeDelay(delay: number | null | undefined) {
    this.#docChangeDelay = validDelay(delay);
  }

  /** The mounted view, or null while there's no controller or the element is out of the page. */
  get view(): EditorView | null {
    return this.#view;
  }

  connectedCallback(): void {
    adoptEarlyProperties(this, ["viewOptions", "docChangeDelay", "schema", "doc", "value", "controller"]);
    if (!this.#hasConnected) {
      // The schema is in now, whatever order a framework set things in: load the last doc or value.
      this.#hasConnected = true;
      const source = this.#sourceBeforeConnect;
      this.#sourceBeforeConnect = null;
      if (source && "doc" in source) this.doc = source.doc;
      else if (source) this.value = source.value;
    }
    this.#mount();
  }

  disconnectedCallback(): void {
    // A move (a keyed reorder, a teleport) disconnects and reconnects in one task: keep the view.
    queueMicrotask(() => {
      if (this.isConnected && this.#mountedIn === this.ownerDocument) return;
      // Out of the page, or moved to another document (a pop-out window): the view is tied to the old one.
      const pendingDoc = this.#unmount();
      if (this.isConnected) this.#mount();
      if (pendingDoc) this.#reportDoc(pendingDoc);
    });
  }

  attributeChangedCallback(name: string, _old: string | null, value: string | null): void {
    if (name === "value") {
      this.value = value;
      return;
    }
    const surface = this.#view?.dom;
    if (!surface) return;
    if (value === null) surface.removeAttribute(name);
    else surface.setAttribute(name, value);
  }

  /** Shows the controller in use, if it isn't shown already. `dropPending`: forget an unreported change. */
  #show(dropPending = false): void {
    const next = this.controller;
    if (next === this.#controller) return;
    const pendingDoc = this.#unmount();
    this.#controller = next;
    if (this.isConnected) this.#mount();
    // After the swap, so a listener that sets `controller` again finds a settled element.
    if (pendingDoc && !dropPending) this.#reportDoc(pendingDoc);
  }

  /** Gives the own editor `doc` (or an empty one). Returns false (after `molat-error`) when the engine refuses it. */
  #loadOwnDoc(request: { readonly doc: Doc | undefined; readonly value: string | null }): boolean {
    const { doc, value } = request;
    const source: LoadRequest = { doc, value, isLoaded: false, failedOver: this.#ownController?.doc ?? null };
    this.#source = source;
    if (!this.#makeOwnEditor(doc)) return false;
    source.isLoaded = true;
    this.#loadedSource = source;
    // Whichever the host set (doc or value), setting it again is ignored, so a re-render keeps the edits.
    this.#lastDocSet = value === null ? (doc ?? null) : null;
    this.#lastValue = value;
    this.#ownInitialDoc = this.#ownController!.doc;
    this.#lastReportedDoc = null;
    // The host replaced the content, so a change it hasn't been told about no longer matters.
    this.#show(true);
    return true;
  }

  #makeOwnEditor(doc?: Doc): boolean {
    let editor: EditorController;
    try {
      editor = createEditor({ ...(doc !== undefined ? { doc } : {}), ...(this.#schema ? { schema: this.#schema } : {}) });
    } catch (error) {
      let code: unknown;
      let message: unknown;
      try {
        ({ code, message } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; message?: unknown });
      } catch {
        // An error that can't be read is still an invalid document.
      }
      this.#fail(typeof code === "string" ? code : "invalid_value", typeof message === "string" ? message : "The document can't be loaded.");
      return false;
    }
    // The headless editor can't measure or focus; its view can.
    const view = () => (this.#controller === controller ? this.#view : null);
    const rectOf: EditorController["rectOf"] = (target) => view()?.rectOf(target) ?? null;
    const focus = () => view()?.focus();
    const controller: EditorController = new Proxy(editor, {
      get: (target, key) => (key === "rectOf" ? rectOf : key === "focus" ? focus : Reflect.get(target, key)),
    });
    this.#ownController = controller;
    return true;
  }

  #fail(code: string, message: string): void {
    this.dispatchEvent(new CustomEvent("molat-error", { detail: { code, message } }));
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
    this.#mountedIn = this.ownerDocument;
    this.#view = mountView(surface, controller, this.#viewOptions);
    this.#unsubscribe = controller.subscribe((change) => this.#onChange(change));
  }

  /** Takes the view down. Returns the document if a `molat-doc-change` was still pending, for the caller to report. */
  #unmount(): Doc | null {
    if (!this.#view) return null;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#view.destroy();
    this.#view.dom.remove();
    this.#view = null;
    const isPending = this.#docChangeTimer !== undefined;
    clearTimeout(this.#docChangeTimer);
    this.#docChangeTimer = undefined;
    return isPending ? (this.#controller?.doc ?? null) : null;
  }

  #onChange(change: EditorChange): void {
    // Armed before molat-change, so a listener that swaps the controller still gets this document reported.
    if (change.docChanged) {
      clearTimeout(this.#docChangeTimer);
      this.#docChangeTimer = setTimeout(() => {
        this.#docChangeTimer = undefined;
        if (this.#controller) this.#reportDoc(this.#controller.doc);
      }, this.docChangeDelay);
    }
    this.dispatchEvent(new CustomEvent("molat-change", { detail: change }));
  }

  #reportDoc(doc: Doc): void {
    // Only the own editor's reports: an explicit controller's document set as `doc` later is a real load.
    if (doc === this.#ownController?.doc) this.#lastReportedDoc = doc;
    this.dispatchEvent(new CustomEvent("molat-doc-change", { detail: { doc } }));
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
