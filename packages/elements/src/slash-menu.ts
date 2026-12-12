import type { Actor, EditorController } from "@molat/engine";
import "@ui-sdk/web/trigger-menu";
import { canChoose, choose, slashChoices } from "./block-choices.ts";
import { define, EditorElement, setMarkup } from "./editor-element.ts";
import { editorTextAdapter, localUser } from "./editor-text-adapter.ts";
import { escapeHtml } from "./formatting.ts";

type TriggerMenuElement = HTMLElement & {
  triggers: unknown;
  editor: unknown;
  open: boolean;
};

/**
 * `<molat-slash-menu>`: typing "/" in the editor lists the blocks it can become,
 * narrowed as you type. Keyboard first, and it opens and closes without animation.
 * Point it at the element people type in with `surface="id"` or the `surface` property (an element or an id).
 */
export class MolatSlashMenu extends EditorElement {
  protected static override readonly earlyProperties = ["controller", "surface", "actor"];

  #surface: HTMLElement | null = null;
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #items: HTMLElement[] = [];
  #actor: Actor = localUser;

  /** Who removes the typed "/query" when a block is chosen. */
  get actor(): Actor {
    return this.#actor;
  }

  set actor(actor: Actor) {
    this.#actor = actor;
    if (this.controller && this.isConnected) this.#connectEditor(this.controller);
  }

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
    if (this.controller && this.isConnected) this.#connectEditor(this.controller);
  }

  protected build(): void {
    const items = slashChoices
      .map(
        (choice) => `
          <ui-trigger-menu-item value="${choice.value}" label="${escapeHtml(choice.label)}" keywords="${escapeHtml(choice.keywords.join(","))}">
            <ui-trigger-menu-item-icon><span class="molat-glyph">${escapeHtml(choice.glyph)}</span></ui-trigger-menu-item-icon>${escapeHtml(choice.label)}
          </ui-trigger-menu-item>`,
      )
      .join("");
    setMarkup(this, `
      <ui-trigger-menu class="molat-slash-menu">
        <div class="molat-visually-hidden"><ui-trigger-menu-status></ui-trigger-menu-status></div>
        <ui-trigger-menu-content class="molat-popup molat-slash-menu-content" side-offset="6" collision-padding="8">
          <ui-trigger-menu-empty class="molat-slash-menu-empty">No matching blocks</ui-trigger-menu-empty>
          <ui-trigger-menu-list aria-label="Blocks">${items}</ui-trigger-menu-list>
        </ui-trigger-menu-content>
      </ui-trigger-menu>
    `);
    this.#items = [...this.querySelectorAll<HTMLElement>("ui-trigger-menu-item")];
    const menu = this.#menu();
    menu.triggers = [{ char: "/" }];
    menu.addEventListener("itemselect", (event) => {
      const detail = (event as CustomEvent<{ value: string; insert(content: string): void }>).detail;
      const controller = this.controller;
      const choice = slashChoices.find((candidate) => candidate.value === detail.value);
      if (!controller || !choice) return;
      // Remove the typed "/query", then turn the block into the choice.
      detail.insert("");
      choose(controller, choice);
    });
  }

  protected update(controller: EditorController): void {
    if (!this.#menu().editor) this.#connectEditor(controller);
    for (const item of this.#items) {
      const choice = slashChoices.find((candidate) => candidate.value === item.getAttribute("value"))!;
      item.toggleAttribute("disabled", !canChoose(controller, choice));
    }
  }

  protected override release(): void {
    const menu = this.#menu();
    if (menu) menu.editor = undefined;
  }

  #connectEditor(controller: EditorController): void {
    const surface = this.surface;
    const menu = this.#menu();
    if (!surface || !menu) return;
    menu.editor = editorTextAdapter(controller, surface, this.actor);
  }

  #menu(): TriggerMenuElement {
    return this.querySelector("ui-trigger-menu") as TriggerMenuElement;
  }
}

define("molat-slash-menu", MolatSlashMenu);

declare global {
  interface HTMLElementTagNameMap {
    "molat-slash-menu": MolatSlashMenu;
  }
}
