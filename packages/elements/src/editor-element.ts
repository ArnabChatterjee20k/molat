import type { EditorChange, EditorController } from "@molat/engine";
import { trackInput } from "./input-modality.ts";
import { onAnswersChange } from "./shown-views.ts";

// On the server there is no HTMLElement; the classes still load and nothing registers.
const ElementBase = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

let lastId = 0;
/** An id unique on the page, for `for` and `id` pairs inside an element's markup. */
export function uniqueId(prefix: string): string {
  return `${prefix}-${++lastId}`;
}

/** How long a tag that was in the page's HTML stays empty without a controller. Then it fills itself in and says in the console what is missing. */
const WAIT_FOR_CONTROLLER_MS = 3000;

/**
 * A custom element driven by an EditorController. It builds its markup once, then
 * reflects the controller's state after every change while it's in the page.
 */
export abstract class EditorElement extends ElementBase {
  /** Properties a framework may set before the element is defined; see `adoptEarlyProperties`. */
  protected static readonly earlyProperties: readonly string[] = ["controller"];
  /** Whether the element is part of another one's markup, which nothing hydrates, and may be used before it has a controller. */
  protected static readonly isPart: boolean = false;
  /** Whether the element does nothing without a controller, so a missing one is worth a word in the console. */
  protected static readonly needsController: boolean = true;

  #controller: EditorController | null = null;
  #unsubscribe: (() => void) | null = null;
  #isBuilt = false;
  #waiting: ReturnType<typeof setTimeout> | undefined;
  /**
   * Whether the tag was in the page's HTML. React may still have to hydrate it, and draws the page again when it finds
   * content it didn't render. It gives a controller only after that, so until then the tag stays empty.
   */
  readonly #isFromHtml = this.isConnected || globalThis.document?.readyState === "loading";

  get controller(): EditorController | null {
    return this.#controller;
  }

  set controller(controller: EditorController | null) {
    if (controller === this.#controller) return;
    this.#disconnectController();
    this.#controller = controller;
    if (this.isConnected) this.#connectController();
  }

  connectedCallback(): void {
    trackInput();
    if (!this.#isFromHtml || (this.constructor as typeof EditorElement).isPart) this.fillIn();
    adoptEarlyProperties(this, (this.constructor as typeof EditorElement).earlyProperties);
    this.#connectController();
    if (!this.#isBuilt) this.#waiting = setTimeout(() => {
      this.fillIn();
      if ((this.constructor as typeof EditorElement).needsController) console.warn(`<${this.localName}> has no controller yet, so its controls do nothing. Set its controller property to your editor's.`);
    }, WAIT_FOR_CONTROLLER_MS);
  }

  disconnectedCallback(): void {
    clearTimeout(this.#waiting);
    this.#disconnectController();
  }

  /** Builds the markup if it isn't there yet. For an element that shows something before it has a controller. */
  protected fillIn(): void {
    if (this.#isBuilt) return;
    clearTimeout(this.#waiting);
    this.#isBuilt = true;
    this.build();
  }

  /** Writes the element's markup. Runs once: the first time it's connected, or gets a controller when the tag was in the page's HTML. */
  protected abstract build(): void;

  /** Reflects the controller's state. Runs on connect, after every change, and when its text becomes read-only or editable or its authors' names change. */
  protected abstract update(controller: EditorController, change?: EditorChange): void;

  /** Lets go of anything the element set up for its controller. */
  protected release(): void {}

  #connectController(): void {
    const controller = this.#controller;
    if (!controller || this.#unsubscribe) return;
    this.fillIn();
    const unsubscribe = controller.subscribe((change) => this.update(controller, change));
    const stopWatching = onAnswersChange(controller, () => this.update(controller));
    this.#unsubscribe = () => {
      unsubscribe();
      stopWatching();
    };
    this.update(controller);
  }

  #disconnectController(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.release();
  }
}

/** An element that follows what is typed in a surface: the element people type in, given as `surface="id"` or as the property. */
export abstract class SurfaceElement extends EditorElement {
  #surface: HTMLElement | null = null;

  get surface(): HTMLElement | null {
    if (this.#surface) return this.#surface;
    const id = this.getAttribute("surface");
    return id ? ((this.getRootNode() as Document).getElementById?.(id) ?? null) : null;
  }

  /** An element, or the id of one: frameworks set a `surface="id"` prop as this property. */
  set surface(surface: HTMLElement | string | null) {
    if (typeof surface === "string") {
      this.#surface = null;
      this.setAttribute("surface", surface);
    } else {
      this.#surface = surface;
    }
    if (this.controller && this.isConnected) this.connectSurface(this.controller);
  }

  /** Starts following the surface. Runs again when another one is set. */
  protected abstract connectSurface(controller: EditorController): void;
}

/**
 * Sends properties set before the element was defined through its setters. A framework that renders
 * the tag first (Svelte 5, Vue `.prop`) writes plain own properties, which would hide the setters.
 */
export function adoptEarlyProperties(element: HTMLElement, names: readonly string[]): void {
  const props = element as unknown as Record<string, unknown>;
  for (const name of names) {
    if (!Object.hasOwn(element, name)) continue;
    const value = props[name];
    delete props[name];
    props[name] = value;
  }
}

/** Replaces an element's children with `html`, parsed before it joins the page so every part upgrades with its children in place. */
export function setMarkup(element: Element, html: string): void {
  const template = element.ownerDocument.createElement("template");
  template.innerHTML = html;
  element.replaceChildren(template.content);
}

export function define(tag: string, element: CustomElementConstructor): void {
  if (typeof customElements !== "undefined" && !customElements.get(tag)) customElements.define(tag, element);
}

/** Fired on a page or shadow root when a `<molat-comment-popover>` gains or loses its store, so Comment buttons can show or hide. */
export const COMMENTS_CHANGE_EVENT = "molat-comments-change";

/** Fired on a page or shadow root when a `<molat-link-popover>` joins or leaves it, so Link buttons can show or hide. */
export const LINK_POPOVER_CHANGE_EVENT = "molat-link-popover-change";

/** Fired on a page or shadow root when a `<molat-find-bar>` gains or loses its editor, so Find buttons can show or hide. */
export const FIND_BAR_CHANGE_EVENT = "molat-find-bar-change";

type LinkPopover = Element & { edit(): void; controller?: unknown };

/** The comment popover as the editor's chrome sees it: whether comments are set up, how to start one, and how to open a thread to answer in, with the reply that wasn't sent if there is one. */
type CommentPopover = Element & { isAvailable: boolean; start(): boolean; openThread(thread: string): boolean; controller?: unknown };

/**
 * The popover (or bar) of `tag` for an element: the one it names with the attribute `attribute="id"`, else the page's
 * popover with `controller` (by default the element's own), else, with `fallBackToFirst`, the first on its page.
 * `isPopover` tells a defined element from a tag that isn't defined yet.
 */
function findPopover<Popover extends Element & { controller?: unknown }>(
  element: Element,
  controller: unknown,
  fallBackToFirst: boolean,
  tag: string,
  attribute: string,
  isPopover: (candidate: Element) => boolean,
): Popover | null {
  const root = element.getRootNode() as Document | ShadowRoot;
  const id = element.getAttribute(attribute);
  if (id) {
    const named = root.getElementById?.(id);
    return named && isPopover(named) ? (named as unknown as Popover) : null;
  }
  const popovers = [...(root.querySelectorAll?.<Popover>(tag) ?? [])].filter(isPopover);
  const own = controller == null ? undefined : popovers.find((popover) => popover.controller === controller);
  return own ?? (fallBackToFirst ? (popovers[0] ?? null) : null);
}

/**
 * The link popover for an element: the one it names with `link-popover="id"`, else the page's popover
 * with `controller` (by default the element's own), else, with `fallBackToFirst`, the first on its page.
 */
export function findLinkPopover(
  element: Element,
  controller: unknown = (element as { controller?: unknown }).controller,
  fallBackToFirst = true,
): LinkPopover | null {
  return findPopover<LinkPopover>(element, controller, fallBackToFirst, "molat-link-popover", "link-popover", (candidate) => "edit" in candidate);
}

/** The comment popover for an element, found the way `findLinkPopover` finds the link popover (`comment-popover="id"`). */
export function findCommentPopover(
  element: Element,
  controller: unknown = (element as { controller?: unknown }).controller,
  fallBackToFirst = true,
): CommentPopover | null {
  return findPopover<CommentPopover>(element, controller, fallBackToFirst, "molat-comment-popover", "comment-popover", (candidate) => "start" in candidate);
}

type FindBar = Element & { open(options?: { replace?: boolean }): void; step(direction: 1 | -1): void; readonly isOpen: boolean; controller?: unknown };

/** The find bar for an element's editor: the one it names with `find-bar="id"`, else the page's bar with `controller`. */
export function findFindBar(element: Element, controller: unknown): FindBar | null {
  return findPopover<FindBar>(element, controller, false, "molat-find-bar", "find-bar", (candidate) => "step" in candidate);
}
