// What every live piece of the page shares: a real editor in the place of its static text, drawing once per frame, and other people's carets.
import "@molat/elements";
import "@molat/elements/styles.css";
import "./live-demo.css";
import type { MolatEditor } from "@molat/elements";
import type { BlockDefinition, Editor, EditorController, Point } from "@molat/engine";
import type { EditorView, InputMode } from "@molat/view";

/** `selector` inside `piece`; the page's HTML and this code are changed together, so it is always there. */
export function partOf<T extends HTMLElement>(piece: HTMLElement, selector: string): T {
  return piece.querySelector<T>(selector)!;
}

let lastPopover = 0;

export interface PageEditorOptions {
  readonly label: string;
  readonly customBlocks?: readonly BlockDefinition[];
}

/** A `<molat-editor>` and its menus in `place`, in the place of the static document that was there. */
export class PageEditor {
  readonly element: MolatEditor;
  readonly #controls: readonly { controller: EditorController | null }[];

  constructor(place: HTMLElement, editor: Editor, { label, customBlocks }: PageEditorOptions) {
    this.element = document.createElement("molat-editor");
    this.element.setAttribute("aria-label", label);
    const input = (new URLSearchParams(location.search).get("input") as InputMode | null) ?? "auto";
    this.element.viewOptions = { actor: editor.actor, input, ...(customBlocks ? { customBlocks } : {}) };
    const bubbleMenu = document.createElement("molat-bubble-menu");
    const linkPopover = document.createElement("molat-link-popover");
    linkPopover.id = `page-links-${++lastPopover}`;
    bubbleMenu.setAttribute("link-popover", linkPopover.id);
    const slashMenu = document.createElement("molat-slash-menu");
    slashMenu.surface = this.element;
    if (customBlocks) slashMenu.blocks = customBlocks;
    this.#controls = [this.element, bubbleMenu, linkPopover, slashMenu] as { controller: EditorController | null }[];
    this.show(editor);
    place.replaceChildren(this.element, bubbleMenu, linkPopover, slashMenu);
  }

  show(editor: Editor): void {
    for (const control of this.#controls) control.controller = editor;
  }

  get view(): EditorView | null {
    return this.element.view;
  }
}

/** Calls `draw` once, in the next frame, however often it is asked. */
export function oncePerFrame(draw: () => void): () => void {
  let isPending = false;
  return () => {
    if (isPending) return;
    isPending = true;
    requestAnimationFrame(() => {
      isPending = false;
      draw();
    });
  };
}

/** Someone else's caret over an editor's text, with their name. */
export class NamedCaret {
  readonly #element = document.createElement("span");
  readonly #place: HTMLElement;

  /** `place` holds the editor and is what the caret is placed in, so it needs a position of its own. */
  constructor(place: HTMLElement, name: string, kind: "user" | "agent") {
    this.#place = place;
    this.#element.className = `named-caret is-${kind}`;
    this.#element.dataset.name = name;
    this.#element.setAttribute("aria-hidden", "true");
    this.#element.hidden = true;
    place.append(this.#element);
  }

  show(view: EditorView | null, point: Point | null): void {
    const rect = point && view?.rectOf({ kind: "text", anchor: point, head: point });
    this.#element.hidden = !rect;
    if (!rect) return;
    const place = this.#place.getBoundingClientRect();
    this.#element.style.transform = `translate(${rect.x - place.x}px, ${rect.y - place.y}px)`;
    this.#element.style.height = `${rect.height}px`;
  }
}

/** Keeps the caret in the text when these buttons are pressed with a pointer. */
export function keepCaretOnPress(...buttons: readonly HTMLElement[]): void {
  for (const button of buttons) button.addEventListener("mousedown", (event) => event.preventDefault());
}

/** Dims a button without `disabled`, which would drop the keyboard's focus. */
export function setAvailable(button: HTMLElement, isAvailable: boolean): void {
  button.setAttribute("aria-disabled", String(!isAvailable));
}

/** Turns on the controls of a piece once they do something. */
export function enableControls(piece: HTMLElement): void {
  for (const control of piece.querySelectorAll<HTMLButtonElement>("[data-live-control]")) control.disabled = false;
}

/** Starts the piece's work while enough of it is on screen, and stops it when it isn't. */
export function whileWatched(piece: HTMLElement, tickMs: number, tick: () => void): void {
  let isWatched = false;
  new IntersectionObserver((entries) => (isWatched = entries.at(-1)!.isIntersecting), { threshold: 0.2 }).observe(piece);
  setInterval(() => {
    if (isWatched) tick();
  }, tickMs);
}

export const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
