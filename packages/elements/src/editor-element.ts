import type { EditorChange, EditorController } from "@molat/engine";
import { trackInput } from "./input-modality.ts";

// On the server there is no HTMLElement; the classes still load and nothing registers.
const ElementBase = (globalThis.HTMLElement ?? class {}) as typeof HTMLElement;

let lastId = 0;
/** An id unique on the page, for `for` and `id` pairs inside an element's markup. */
export function uniqueId(prefix: string): string {
  return `${prefix}-${++lastId}`;
}

/**
 * A custom element driven by an EditorController. It builds its markup once, then
 * reflects the controller's state after every change while it's in the page.
 */
export abstract class EditorElement extends ElementBase {
  /** Properties a framework may set before the element is defined; see `adoptEarlyProperties`. */
  protected static readonly earlyProperties: readonly string[] = ["controller"];

  #controller: EditorController | null = null;
  #unsubscribe: (() => void) | null = null;
  #isBuilt = false;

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
    if (!this.#isBuilt) {
      this.#isBuilt = true;
      this.build();
    }
    adoptEarlyProperties(this, (this.constructor as typeof EditorElement).earlyProperties);
    this.#connectController();
  }

  disconnectedCallback(): void {
    this.#disconnectController();
  }

  /** Writes the element's markup. Runs once, the first time it's connected. */
  protected abstract build(): void;

  /** Reflects the controller's state. Runs on connect and after every change. */
  protected abstract update(controller: EditorController, change?: EditorChange): void;

  /** Lets go of anything the element set up for its controller. */
  protected release(): void {}

  #connectController(): void {
    const controller = this.#controller;
    if (!controller || this.#unsubscribe) return;
    this.#unsubscribe = controller.subscribe((change) => this.update(controller, change));
    this.update(controller);
  }

  #disconnectController(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    this.release();
  }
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

type LinkPopover = Element & { edit(): void; controller?: unknown };

/**
 * The link popover for an element: the one it names with `link-popover="id"`, else the page's popover
 * with `controller` (by default the element's own), else, with `fallBackToFirst`, the first on its page.
 */
export function findLinkPopover(
  element: Element,
  controller: unknown = (element as { controller?: unknown }).controller,
  fallBackToFirst = true,
): LinkPopover | null {
  const root = element.getRootNode() as Document | ShadowRoot;
  const id = element.getAttribute("link-popover");
  if (id) {
    const named = root.getElementById?.(id);
    return named && "edit" in named ? (named as LinkPopover) : null;
  }
  const popovers = [...(root.querySelectorAll?.<LinkPopover>("molat-link-popover") ?? [])].filter((popover) => "edit" in popover);
  const own = controller == null ? undefined : popovers.find((popover) => popover.controller === controller);
  return own ?? (fallBackToFirst ? (popovers[0] ?? null) : null);
}
