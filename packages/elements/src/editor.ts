import {
  createEditor,
  createSchema,
  findUnknownContent,
  type Doc,
  type Editor,
  type EditorChange,
  type EditorController,
  type Schema,
  type SchemaSpec,
} from "@molat/engine";
import {
  mountView,
  type AuthorNames,
  type EditorView,
  type PasteLoss,
  type ViewOptions,
} from "@molat/view";
import { type ChartSourceFollower, followChartSources } from "./chart-sources.ts";
import type { ImageUploader } from "./image-upload.ts";
import { loadPasteReader, readWithLoaded } from "./paste-reader.ts";
import { adoptEarlyProperties, define } from "./editor-element.ts";
import { createRefusedEditNotice, type RefusedEditDetail, type RefusedEditNotice } from "./refused-edit.ts";
import { startShowing, stopShowing, tellAnswersChange } from "./shown-views.ts";
import { createAnnouncementRegion, formattingAnnouncer } from "./format-announcements.ts";
import { PeerCarets, type EditorPeer } from "./peer-carets.ts";
import { trackInput } from "./input-modality.ts";
import { listenForCommentShortcut } from "./comment-shortcut.ts";
import { listenForFindShortcuts } from "./find-shortcuts.ts";
import { listenForLinkShortcut } from "./link-shortcut.ts";
import { listenForSuggestionShortcuts } from "./suggestion-shortcuts.ts";
import { listenForMenuShortcut } from "./menu-shortcut.ts";

// On the server there is no HTMLElement; the class still loads and nothing registers.
const ElementBase = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

/** How long the document must stay unchanged before `molat-doc-change` fires, by default. */
export const DEFAULT_DOC_CHANGE_DELAY = 300;

/** The longest `value` the element parses, in characters (JSON from a page or a server is untrusted). */
export const MAX_VALUE_LENGTH = 4 * 1024 * 1024;

/** How many of the own editor's reports a host can send back out of order and still have them read as echoes. */
export const REMEMBERED_REPORTS = 8;

/** Labels set on `<molat-editor>` that belong on the text box inside it. */
const SURFACE_LABELS = ["aria-label", "aria-labelledby", "aria-describedby"];

/** The text box's accessible name while the page gives it none. */
export const DEFAULT_SURFACE_LABEL = "Editor";

/**
 * How long after mounting the notice is first filled: a live region filled right after it is
 * inserted is often missed, so screen readers get time to register it empty first.
 */
const NOTICE_FILL_DELAY = 150;

/** Said when a paste doesn't go in as it was copied, by what it lost. */
const PASTE_NOTICES: Readonly<Record<PasteLoss, string>> = {
  formatting: "What you pasted is too large or complex to keep its formatting, so it was pasted as plain text. To keep the formatting, undo and paste it in smaller parts.",
  "too large": "What you copied is too large to paste at once. Paste it in smaller parts.",
  "formatting not loaded": "The formatting of what you pasted couldn't be loaded, so it was pasted as plain text. To keep the formatting, undo and paste it again.",
  "not loaded": "What reads this kind of content couldn't be loaded, so nothing was pasted. Paste it again.",
  refused: "This can't be pasted here. Put the cursor in another line of text, without selecting anything, and paste again.",
};

/** Shown below the text box while the document holds content the schema doesn't know. */
const UNKNOWN_CONTENT_NOTICE = "This document contains content this editor can't display; it is kept unchanged.";

/** Schemas compiled from view options' specs; null for a spec that doesn't compile. */
const compiledSchemas = new WeakMap<SchemaSpec, Schema | null>();

function compiled(spec: SchemaSpec): Schema | null {
  let schema = compiledSchemas.get(spec);
  if (schema === undefined) {
    try {
      schema = createSchema(spec);
    } catch {
      schema = null;
    }
    compiledSchemas.set(spec, schema);
  }
  return schema;
}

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

/** A document the host asked the own editor to show: from `doc` (value null) or from `value`. */
interface LoadRequest {
  readonly doc: Doc | undefined;
  readonly value: string | null;
  /** The document shown when it was asked for: retrying it is safe while that's still shown. */
  readonly askedOver: Doc | null;
}

export interface MolatEditorEventMap {
  /** After every applied transaction: typing, commands, remote and agent edits. */
  "molat-change": CustomEvent<EditorChange>;
  /** Once the document has stopped changing for `docChangeDelay` ms, and when the view unmounts (leaving the page, a new controller) with a change pending; loading a new document drops it. */
  "molat-doc-change": CustomEvent<{ readonly doc: Doc }>;
  /** A `doc` or `value` it couldn't load; it keeps showing what it showed. Codes: invalid_value, too_large, and the engine's (schema_violation, too_deep, …). */
  "molat-error": CustomEvent<{ readonly code: string; readonly message: string }>;
  /** A key, typing, a paste or a drop did nothing, for a reason worth telling. The element shows `message` beside the text unless the page calls `preventDefault()`. */
  "molat-edit-refused": CustomEvent<RefusedEditDetail>;
}

/**
 * `<molat-editor>`: the editable document. It renders a controller's document into a text box
 * inside itself with @molat/view, then reports changes as DOM events. The controller is the one
 * you set, or else its own editor (with history), made from `doc` or `value` (with neither, it
 * shows nothing). A document set before the element first joins the page loads when it does.
 * Formatting toggles made in the text box ("Bold on") are read out from a polite status beside it.
 * The element's own attributes stay with whoever renders it (a framework, a template).
 */
export class MolatEditor extends ElementBase {
  static readonly observedAttributes = [...SURFACE_LABELS, "value", "readonly"];

  /** Set through `controller`; wins over the element's own editor. */
  #explicitController: EditorController | null = null;
  /** The element's own editor, made from `doc`, `value` or nothing. */
  #ownController: EditorController | null = null;
  /** Every own editor this element has made, with the schema it was made with. */
  #ownControllers = new WeakMap<EditorController, Schema>();
  /** The controller the view shows (or will, once the element is in the page). */
  #controller: EditorController | null = null;
  #schema: Schema | undefined;
  /** The own editor's last REMEMBERED_REPORTS reports since it loaded, newest last: one set back as `doc` or `value` (a save answered late) changes nothing. */
  #reports: Doc[] = [];
  /** The last `doc` object or `value` string set: setting it again (a host re-rendering) keeps the edits. */
  #lastInput: Doc | string | null = null;
  /** What the host asked for last; it failed to load if it isn't `#loaded`. */
  #wanted: LoadRequest | null = null;
  /** What the own editor shows. */
  #loaded: LoadRequest | null = null;
  /** The own editor's document when it was made: while it's unchanged, a new schema reloads it. */
  #ownInitialDoc: Doc | null = null;
  /** Whether the element has joined a page: until then, `doc` and `value` wait for `schema`. */
  #hasConnected = false;
  /** The last `doc` or `value` set before the element first joined the page. */
  #sourceBeforeConnect: { readonly doc: Doc } | { readonly value: string } | null = null;
  #isLocked = false;
  #assets: ImageUploader | null = null;
  #documentId = "";
  #authorNames: AuthorNames | null = null;
  #peers: readonly EditorPeer[] = [];
  /** Draws `#peers` over the text; null while there are none. */
  #peerCarets: PeerCarets | null = null;
  #viewOptions: ViewOptions = {};
  #view: EditorView | null = null;
  /** The schema the mounted view reads the document with; the notice uses the same one. */
  #viewSchema: Schema | undefined;
  /** Says, as a polite live region, that the document holds content the schema doesn't know. */
  #notice: HTMLElement | null = null;
  /** Says, as a polite live region, what of a paste was left out, until the next edit. */
  #pasteNotice: HTMLElement | null = null;
  #noticeTimer: ReturnType<typeof setTimeout> | undefined;
  /** The document the view was mounted in: its listeners and styles live there. */
  #mountedIn: Document | null = null;
  #unsubscribe: (() => void) | null = null;
  /** Gives charts the tables they follow. */
  #chartSources: ChartSourceFollower | null = null;
  /** Where formatting toggles are announced to screen readers, beside the text box. */
  #announcements: HTMLElement | null = null;
  #announce: ((change: EditorChange) => void) | null = null;
  /** Says why an edit was refused, beside the text box. */
  #refusedEdit: RefusedEditNotice | null = null;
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
    // One of its own editors set back (a host sharing editor.controller with every element) isn't explicit.
    this.#explicitController = controller && !this.#ownControllers.has(controller) ? controller : null;
    this.#show();
  }

  /**
   * The document shown. Setting one gives the element's own editor that document, with a new
   * history; it shows once no explicit `controller` is set. Ignored, so feeding reports back or
   * re-rendering doesn't reset the caret: the last doc or value set (even one that failed: only a new
   * schema retries it), the own editor's current document, its last REMEMBERED_REPORTS reports in
   * `molat-doc-change` since it loaded (in any order), copies of those, and, after a failed load, the doc that's shown. null and undefined are
   * ignored. A document that isn't valid fires `molat-error`.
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
    if (typeof doc !== "object" || Array.isArray(doc)) {
      this.#fail("invalid_value", "A doc is a Molat document: { blocks: [...] }.");
      return;
    }
    if (doc === this.#lastInput) return;
    this.#lastInput = doc;
    let isEcho: boolean;
    try {
      isEcho = this.#isEcho(doc) || (this.#hasFailed() && doc === this.#loaded!.doc && this.#loaded!.value === null);
    } catch {
      this.#fail("invalid_value", "A doc is a Molat document: { blocks: [...] }.");
      return;
    }
    // The host wants what's shown: a document that failed before is no longer asked for.
    if (isEcho) this.#wanted = this.#loaded;
    else this.#ask({ doc, value: null, askedOver: this.#ownController?.doc ?? null });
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
    if (value === this.#lastInput) return;
    this.#lastInput = value;
    if (value.length > MAX_VALUE_LENGTH) {
      this.#fail("too_large", `A value is at most ${MAX_VALUE_LENGTH} characters.`);
      return;
    }
    // Its own document, or the last one it reported, coming back as the same JSON: nothing to parse.
    const isSameJson =
      (this.#ownController !== null && value === JSON.stringify(this.#ownController.doc)) ||
      (this.#reports.length > 0 && value === JSON.stringify(this.#reports.at(-1))) ||
      (this.#hasFailed() && value === this.#loaded!.value);
    if (isSameJson) {
      this.#wanted = this.#loaded;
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
    // The same content with other key order or spacing (saved as jsonb, pretty-printed).
    if (doc !== undefined && this.#isEcho(doc)) {
      this.#wanted = this.#loaded;
      return;
    }
    this.#ask({ doc: doc as Doc | undefined, value, askedOver: this.#ownController?.doc ?? null });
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
    const wanted = this.#wanted;
    const loaded = this.#loaded;
    if (!wanted) return;
    const shown = this.#ownController?.doc ?? null;
    const isUnedited = shown === null || shown === this.#ownInitialDoc;
    // A failed document with nothing typed since: a host set doc, then the schema it needs.
    const isRetryable = wanted !== loaded && shown === wanted.askedOver;
    if (!isUnedited && !isRetryable) return; // the user's edits win; the schema waits for the next document
    if (this.#tryLoad(wanted)) return;
    // A molat-error listener that set a new document or schema wins; edits are never replaced.
    const isSettled = this.#wanted === wanted && this.#loaded === loaded && this.#schema === schema;
    if (!isSettled || !isUnedited || !loaded || loaded === wanted) return;
    // Still failing: move what's shown to the new schema, quietly (the host didn't just ask for it),
    // and keep the failed input as the last one set, so setting it again stays ignored.
    const lastInput = this.#lastInput;
    if (this.#tryLoad(loaded, false)) this.#lastInput = lastInput;
  }

  /** Read when the view mounts (a new controller, or joining the page); later changes wait for the next mount. */
  get viewOptions(): ViewOptions {
    return this.#viewOptions;
  }

  set viewOptions(options: ViewOptions) {
    this.#viewOptions = options;
  }

  /**
   * Whether people can read, select and copy the text but not change it: typing, paste, drop, undo and shortcuts do
   * nothing, and the toolbar and menus for this editor disable their commands. Attribute: `readonly`. Switching it
   * keeps the selection. Changes made through the controller still show, whoever makes them.
   */
  get readOnly(): boolean {
    return this.hasAttribute("readonly");
  }

  set readOnly(isReadOnly: boolean | null | undefined) {
    this.toggleAttribute("readonly", Boolean(isReadOnly));
  }

  /**
   * Whether the document takes no edits from this person. While true the text is read-only whatever `readOnly` says, and
   * `readOnly` stays the page's own choice. `connectBackend` (`@molat/sync/backend`) sets it from the backend's access.
   */
  get isLocked(): boolean {
    return this.#isLocked;
  }

  set isLocked(isLocked: boolean | null | undefined) {
    this.#isLocked = Boolean(isLocked);
    this.#followReadOnly();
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

  /**
   * Where image files are uploaded: a backend's `assets`, or any `{ upload(file, { documentId, name }) }`.
   * The slash menu pointed at this editor reads it, so the Image file option appears and pasted images upload
   * when it is set. A plain property: set it again or to null at any time.
   */
  get assets(): ImageUploader | null {
    return this.#assets;
  }

  set assets(assets: ImageUploader | null | undefined) {
    this.#assets = assets ?? null;
  }

  /**
   * Finds the name people know an author by, such as `(author) => users.get(author.id)?.name`. Suggestions and comments
   * then show that name, here and in the cards and panels with this editor's controller; an author it has no name for
   * shows by id. It answers at once: set it again (the same function will do) when it knows more names.
   */
  get authorNames(): AuthorNames | null {
    return this.#authorNames;
  }

  set authorNames(names: AuthorNames | null | undefined) {
    this.#authorNames = names ?? null;
    if (!this.#view || !this.#controller) return;
    this.#view.setAuthorNames(this.#namesForView());
    tellAnswersChange(this.#controller);
  }

  /** A new function each time, so setting the same one again counts as a change. */
  #namesForView(): AuthorNames | null {
    const names = this.#authorNames ?? this.#viewOptions.authorNames;
    return names ? (author) => names(author) : null;
  }

  /** The id of the document shown, passed to `assets` with each upload. */
  get documentId(): string {
    return this.#documentId;
  }

  set documentId(documentId: string | null | undefined) {
    this.#documentId = documentId ?? "";
  }

  /**
   * The other people in the document: each one's caret is drawn in the text with their name and colour, and what they
   * selected is tinted. Set a new list whenever one of them joins, moves or leaves; edits in between move the carets
   * along. `connectBackend` sets it. Anyone whose caret is in a block that is gone isn't drawn.
   */
  get peers(): readonly EditorPeer[] {
    return this.#peers;
  }

  set peers(peers: readonly EditorPeer[] | null | undefined) {
    this.#peers = peers ?? [];
    this.#showPeers();
  }

  #showPeers(): void {
    if (this.#peers.length === 0) {
      this.#peerCarets?.destroy();
      this.#peerCarets = null;
      return;
    }
    if (!this.#view || !this.#controller) return;
    this.#peerCarets ??= new PeerCarets(this, this.#view, this.#controller);
    this.#peerCarets.show(this.#peers);
  }

  /** The mounted view, or null while there's no controller or the element is out of the page. */
  get view(): EditorView | null {
    return this.#view;
  }

  connectedCallback(): void {
    trackInput();
    adoptEarlyProperties(this, ["viewOptions", "readOnly", "isLocked", "docChangeDelay", "schema", "doc", "value", "controller", "assets", "documentId", "authorNames", "peers"]);
    if (!this.#hasConnected) {
      // The schema is in now, whatever order a framework set things in: load the last doc or value.
      this.#hasConnected = true;
      const source = this.#sourceBeforeConnect;
      this.#sourceBeforeConnect = null;
      if (source && "doc" in source) this.doc = source.doc;
      else if (source) this.value = source.value;
    }
    this.#mount();
    this.#showPeers();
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
    if (name === "readonly") {
      this.#followReadOnly();
      return;
    }
    const surface = this.#view?.dom;
    if (!surface) return;
    if (value === null) surface.removeAttribute(name);
    else surface.setAttribute(name, value);
    this.#nameSurface(surface);
  }

  /**
   * Names the text box DEFAULT_SURFACE_LABEL while the element gives it neither aria-label nor
   * aria-labelledby. An empty or blank one names nothing, as in the accessible name computation.
   */
  #nameSurface(surface: HTMLElement): void {
    const names = (attribute: string) => (this.getAttribute(attribute) ?? "").trim() !== "";
    if (names("aria-label")) return;
    if (names("aria-labelledby")) surface.removeAttribute("aria-label");
    else surface.setAttribute("aria-label", DEFAULT_SURFACE_LABEL);
  }

  #followReadOnly(): void {
    this.#view?.setReadOnly(this.#isReadOnlyAsked());
    this.#refusedEdit?.clear();
    if (this.#controller) tellAnswersChange(this.#controller);
  }

  /** `isLocked` and `viewOptions.readOnly` ask for it too, whatever the attribute says. */
  #isReadOnlyAsked(): boolean {
    return this.readOnly || this.#isLocked || this.#viewOptions.readOnly === true;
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

  /** Loads what the host asked for. Setting the same input again does nothing; a new schema retries a failure. */
  #ask(request: LoadRequest): void {
    this.#wanted = request;
    this.#tryLoad(request);
  }

  /** Whether what the host asked for last failed to load. */
  #hasFailed(): boolean {
    return this.#loaded !== null && this.#wanted !== this.#loaded;
  }

  /** Whether `doc` is the own editor's document or one of its remembered reports, or a copy of one (Vue's ref() and Svelte's $state hand back proxied copies). Throws if reading `doc` throws. */
  #isEcho(doc: unknown): boolean {
    const own = this.#ownController?.doc;
    if (doc === own || this.#reports.includes(doc as Doc)) return true;
    if (own !== undefined && hasSameContent(doc, own)) return true;
    for (let i = this.#reports.length - 1; i >= 0; i--) if (hasSameContent(doc, this.#reports[i])) return true;
    return false;
  }

  /** Gives the own editor the request's document. Returns false (after `molat-error`, if `reportsErrors`) when the engine refuses it. */
  #tryLoad(request: LoadRequest, reportsErrors = true): boolean {
    if (!this.#makeOwnEditor(request.doc, reportsErrors)) return false;
    this.#loaded = request;
    this.#ownInitialDoc = this.#ownController!.doc;
    this.#lastInput = request.value ?? request.doc ?? null;
    this.#reports = [];
    // The host replaced the content, so a change it hasn't been told about no longer matters.
    this.#show(true);
    return true;
  }

  #makeOwnEditor(doc: Doc | undefined, reportsErrors: boolean): boolean {
    let editor: Editor;
    try {
      editor = createEditor({ ...(doc !== undefined ? { doc } : {}), ...(this.#schema ? { schema: this.#schema } : {}) });
      // This doc isn't shared, so a table left with hidden cells can be repaired right here.
      editor.repairTables();
    } catch (error) {
      let code: unknown;
      let message: unknown;
      try {
        ({ code, message } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; message?: unknown });
      } catch {
        // An error that can't be read is still an invalid document.
      }
      if (reportsErrors) this.#fail(typeof code === "string" ? code : "invalid_value", typeof message === "string" ? message : "The document can't be loaded.");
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
    this.#ownControllers.set(controller, editor.schema);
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
    this.#nameSurface(surface);
    const notice = this.ownerDocument.createElement("p");
    notice.className = "molat-unknown-notice";
    notice.setAttribute("role", "status");
    this.#notice = notice;
    const announcements = createAnnouncementRegion(this.ownerDocument);
    const { actor = controller.actor, onEditRefused } = this.#viewOptions;
    const refusedEdit = createRefusedEditNotice(this, surface, controller, () => this.#view, [controller.actor, actor]);
    this.#refusedEdit = refusedEdit;
    // Below the text box: appearing or going moves none of the text being read or typed.
    const pasteNotice = this.ownerDocument.createElement("p");
    pasteNotice.className = "molat-paste-notice";
    pasteNotice.setAttribute("role", "status");
    this.#pasteNotice = pasteNotice;
    this.replaceChildren(surface, notice, refusedEdit.region, announcements, pasteNotice);
    this.#mountedIn = this.ownerDocument;
    const schema = this.#readingSchema(controller);
    const withSchema = schema && !this.#viewOptions.schema ? { ...this.#viewOptions, schema: schema.spec } : this.#viewOptions;
    // Pastes are read for the document's schema (the default one when it isn't known), unless the host brings its own reader.
    const readPasted = (kind: "html" | "text") => (pasted: string) => readWithLoaded(kind, pasted, withSchema.schema, withSchema.customBlocks ?? []);
    const isOwnReader = { html: !withSchema.readPastedHtml, text: !withSchema.readPastedText };
    const options: ViewOptions = {
      ...withSchema,
      readPastedHtml: withSchema.readPastedHtml ?? readPasted("html"),
      readPastedText: withSchema.readPastedText ?? readPasted("text"),
      loadPasteReader: withSchema.loadPasteReader ?? ((kind) => (isOwnReader[kind] ? loadPasteReader() : null)),
      onPasteLoss:
        withSchema.onPasteLoss ??
        ((loss) => {
          // The reason a paste was refused, just given, says more than the notice. Only one of them shows.
          if (loss === "refused" && refusedEdit.isExplained) return;
          refusedEdit.clear();
          pasteNotice.textContent = PASTE_NOTICES[loss];
        }),
    };
    this.#viewSchema = schema;
    const names = this.#namesForView();
    this.#view = mountView(surface, controller, {
      ...options,
      readOnly: this.#isReadOnlyAsked(),
      ...(names ? { authorNames: names } : {}),
      onEditRefused: (refused) => {
        onEditRefused?.(refused);
        pasteNotice.textContent = "";
        refusedEdit.refused(refused);
      },
    });
    // Ahead of the first paste. One that fails is tried again at the paste, which tells.
    if (isOwnReader.html || isOwnReader.text) surface.addEventListener("focus", () => void (this.#view?.isReadOnly || loadPasteReader()?.catch(() => {})));
    // Menus given this controller measure and focus through this view, whoever made the controller.
    startShowing(controller, this.#view, this.#ownControllers.has(controller));
    this.#announcements = announcements;
    this.#announce = formattingAnnouncer(controller, surface, announcements);
    listenForFindShortcuts(this, surface, controller, this.#view);
    listenForLinkShortcut(this, surface, controller, this.#view);
    listenForCommentShortcut(this, surface, controller, this.#view);
    listenForSuggestionShortcuts(surface, controller, this.#view, refusedEdit.refused);
    listenForMenuShortcut(this, surface, controller);
    this.#unsubscribe = controller.subscribe((change) => this.#onChange(change));
    this.#chartSources = followChartSources(surface, controller);
    this.#showPeers();
    this.#scheduleNotice(NOTICE_FILL_DELAY);
  }

  /**
   * The schema the shown document is read with, to tell what it doesn't know: the view options'
   * schema, else the own editor's. Unknown for a controller set from outside without one.
   */
  #readingSchema(controller: EditorController): Schema | undefined {
    const spec = this.#viewOptions.schema;
    if (spec) return compiled(spec) ?? undefined;
    return this.#ownControllers.get(controller);
  }

  #scheduleNotice(delay: number): void {
    clearTimeout(this.#noticeTimer);
    this.#noticeTimer = setTimeout(() => {
      this.#noticeTimer = undefined;
      this.#showNotice();
    }, delay);
  }

  #showNotice(): void {
    const controller = this.#controller;
    if (!this.#notice || !controller) return;
    const schema = this.#viewSchema;
    const text = schema && findUnknownContent(controller.doc, schema).length > 0 ? UNKNOWN_CONTENT_NOTICE : "";
    // Written only when it changes, so it is announced once.
    if (this.#notice.textContent !== text) this.#notice.textContent = text;
  }

  /** Takes the view down. Returns the document if a `molat-doc-change` was still pending, for the caller to report. */
  #unmount(): Doc | null {
    if (!this.#view) return null;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.#peerCarets?.destroy();
    this.#peerCarets = null;
    this.#chartSources?.stop();
    this.#chartSources = null;
    if (this.#controller) stopShowing(this.#controller, this.#view);
    this.#announce = null;
    this.#announcements?.remove();
    this.#announcements = null;
    this.#refusedEdit?.region.remove();
    this.#refusedEdit = null;
    this.#view.destroy();
    this.#view.dom.remove();
    this.#view = null;
    clearTimeout(this.#noticeTimer);
    this.#noticeTimer = undefined;
    this.#notice?.remove();
    this.#notice = null;
    this.#pasteNotice?.remove();
    this.#pasteNotice = null;
    const isPending = this.#docChangeTimer !== undefined;
    clearTimeout(this.#docChangeTimer);
    this.#docChangeTimer = undefined;
    return isPending ? (this.#controller?.doc ?? null) : null;
  }

  #onChange(change: EditorChange): void {
    this.#announce?.(change);
    this.#refusedEdit?.onChange(change);
    this.#peerCarets?.follow(change);
    // Armed before molat-change, so a listener that swaps the controller still gets this document reported.
    if (change.docChanged) {
      // A collaborator's edit leaves it up: the person may not have read it yet.
      if (this.#pasteNotice?.textContent && change.transaction.addToHistory !== false) this.#pasteNotice.textContent = "";
      this.#chartSources?.update(change);
      // Checked once the document settles, not on every keystroke: it reads the whole document.
      this.#scheduleNotice(this.docChangeDelay);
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
    if (doc === this.#ownController?.doc && this.#reports.at(-1) !== doc) {
      this.#reports.push(doc);
      if (this.#reports.length > REMEMBERED_REPORTS) this.#reports.shift();
    }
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
