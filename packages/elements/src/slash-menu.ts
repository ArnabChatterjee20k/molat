import type { Actor, BlockDefinition, EditorController } from "@molat/engine";
import "@ui-sdk/web/trigger-menu";
import { canChoose, choose, customBlockChoices, slashChoices, type BlockChoice } from "./block-choices.ts";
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
 * Custom blocks with a `menu` entry, set through the `blocks` property, are listed after the built-ins.
 */
export class MolatSlashMenu extends EditorElement {
  protected static override readonly earlyProperties = ["controller", "surface", "actor", "blocks"];

  #surface: HTMLElement | null = null;
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #items: HTMLElement[] = [];
  #list: HTMLElement | null = null;
  #actor: Actor = localUser;
  #blocks: readonly BlockDefinition[] = [];
  #choices: readonly BlockChoice[] = slashChoices;

  /** Custom blocks (from `defineBlock`) to offer; those with a `menu` entry are listed. */
  get blocks(): readonly BlockDefinition[] {
    return this.#blocks;
  }

  set blocks(blocks: readonly BlockDefinition[]) {
    this.#blocks = blocks;
    this.#choices = [...slashChoices, ...customBlockChoices(blocks)];
    this.#renderItems();
  }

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
    setMarkup(this, `
      <ui-trigger-menu class="molat-slash-menu">
        <div class="molat-visually-hidden"><ui-trigger-menu-status></ui-trigger-menu-status></div>
        <ui-trigger-menu-content class="molat-popup molat-slash-menu-content" side-offset="6" collision-padding="8">
          <ui-trigger-menu-empty class="molat-slash-menu-empty">No matching blocks</ui-trigger-menu-empty>
          <ui-trigger-menu-list aria-label="Blocks"></ui-trigger-menu-list>
        </ui-trigger-menu-content>
      </ui-trigger-menu>
    `);
    this.#list = this.querySelector("ui-trigger-menu-list");
    this.#renderItems();
    const menu = this.#menu();
    menu.triggers = [{ char: "/" }];
    menu.addEventListener("itemselect", (event) => {
      const detail = (event as CustomEvent<{ value: string; insert(content: string): void }>).detail;
      const controller = this.controller;
      const choice = this.#choices.find((candidate) => candidate.value === detail.value);
      if (!controller || !choice) return;
      // Remove the typed "/query", then turn the block into the choice.
      detail.insert("");
      choose(controller, choice);
    });
  }

  protected update(controller: EditorController): void {
    if (!this.#menu().editor) this.#connectEditor(controller);
    this.#updateItems(controller);
  }

  #updateItems(controller: EditorController): void {
    this.#items.forEach((item, index) => item.toggleAttribute("disabled", !canChoose(controller, this.#choices[index]!)));
  }

  /** Writes one item per choice. Labels, keywords and icons come from app code, so all of it is escaped. */
  #renderItems(): void {
    const list = this.#list;
    if (!list) return;
    const items = this.#choices
      .map(
        (choice) => `
          <ui-trigger-menu-item value="${escapeHtml(choice.value)}" label="${escapeHtml(choice.label)}" keywords="${escapeHtml(choice.keywords.join(","))}">
            <ui-trigger-menu-item-icon><span class="molat-glyph">${escapeHtml(choice.glyph)}</span></ui-trigger-menu-item-icon>${escapeHtml(choice.label)}
          </ui-trigger-menu-item>`,
      )
      .join("");
    setMarkup(list, items);
    this.#items = [...list.querySelectorAll<HTMLElement>("ui-trigger-menu-item")];
    if (this.controller) this.#updateItems(this.controller);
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
