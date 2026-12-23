import type { EditorChange, EditorController } from "@molat/engine";
import "@ui-sdk/web/trigger-menu";
import { setMarkup, SurfaceElement } from "./editor-element.ts";
import { editorTextAdapter, typedQuery, type TypedQuery } from "./editor-text-adapter.ts";
import { escapeHtml } from "./formatting.ts";
import { isReadOnly } from "./read-only.ts";
import { textHasFocus } from "./shown-views.ts";
import { blockText, findBlock } from "./doc-reading.ts";

type TriggerMenuElement = HTMLElement & {
  triggers: unknown;
  editor: ReturnType<typeof editorTextAdapter> | undefined;
  open: boolean;
  api: { setOpen(open: boolean): boolean; open(options: { trigger: string }): Promise<unknown> };
};

/** What a caret menu lists, opens for and says. */
export interface CaretMenuSetup {
  /** The character that opens it. */
  readonly trigger: string;
  /** The characters what is typed after the trigger may hold. */
  readonly queryPattern: RegExp;
  /** Up to how many words that may be. 1 when absent. */
  readonly queryWords?: number;
  readonly maxQueryLength: number;
  /** The list's name for assistive technology. */
  readonly listLabel: string;
  readonly messages: { readonly empty: string; readonly loading: string; readonly failed: string };
}

/** The menus that can be opened for each controller, oldest first. */
const menusOf = new WeakMap<EditorController, CaretMenu<unknown>[]>();

/** The `tag` menu ready to open for a controller. When several are, the one whose text box has focus, else the newest. */
export function caretMenuFor(controller: EditorController, tag: string): CaretMenu<unknown> | undefined {
  const ready = (menusOf.get(controller) ?? []).filter((menu) => menu.localName === tag && menu.isOffered);
  return ready.find((menu) => menu.surface?.contains(menu.ownerDocument.activeElement)) ?? ready.at(-1);
}

/** Whether what is typed at the caret is code, where text stays as typed. */
export function isInCode(controller: EditorController): boolean {
  const selection = controller.selection;
  if (selection.kind !== "text") return false;
  return findBlock(controller.doc, selection.head.blockId)?.type === "code_block" || controller.activeMarks().some((mark) => mark.type === "code");
}

/**
 * A list at the caret that opens when its trigger is typed at the start of a word, narrows as you type,
 * and puts the chosen item in place of what was typed, in one undo step. Keyboard first, never animated.
 * Subclasses say what it lists (`find`), how an item looks and what choosing it inserts. The slash menu
 * opens one through `openInPlaceOf`.
 */
export abstract class CaretMenu<Item> extends SurfaceElement {
  protected static override readonly earlyProperties: readonly string[] = ["controller", "surface"];

  protected abstract readonly setup: CaretMenuSetup;

  #menu!: TriggerMenuElement;
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #list!: HTMLElement;
  #message!: HTMLElement;
  /** The items listed, by the value of their element. */
  #items = new Map<string, Item>();
  #lastValue = 0;
  /** What the list was last filled for; null while closed. */
  #query: string | null = null;
  #search: AbortController | null = null;
  #isLoading = false;
  /** Set while the slash menu opened it: it then opens before anything is typed after the trigger. */
  #isAsked = false;

  /** Whether the menu has anything to offer. The slash menu lists it only then. */
  get isOffered(): boolean {
    return true;
  }

  /** The items for what was typed after the trigger, best first. An answer that comes later is dropped once `signal` is aborted. */
  protected abstract find(query: string, signal: AbortSignal): readonly Item[] | Promise<readonly Item[]>;
  /** What an item is called, read by assistive technology. */
  protected abstract labelOf(item: Item): string;
  /** An item's content as HTML. Whatever comes from outside must be escaped. */
  protected abstract markupOf(item: Item): string;
  /** Puts the item in place of what was typed, in one undo step. */
  protected abstract insert(controller: EditorController, item: Item, query: TypedQuery): void;
  /** Whether typing this opens the menu. `query` is what follows the trigger. */
  protected opensFor(_query: string): boolean {
    return true;
  }
  /** Whether an item listed for an earlier query stays while the items for this one load. */
  protected staysFor(_item: Item, _query: string): boolean {
    return false;
  }

  protected build(): void {
    const { trigger, queryPattern, queryWords, maxQueryLength, listLabel } = this.setup;
    setMarkup(this, `
      <ui-trigger-menu>
        <div class="molat-visually-hidden"><ui-trigger-menu-status></ui-trigger-menu-status></div>
        <ui-trigger-menu-content class="molat-popup molat-slash-menu-content molat-caret-menu-content" side-offset="6" collision-padding="8">
          <ui-trigger-menu-empty class="molat-slash-menu-empty"><span></span></ui-trigger-menu-empty>
          <ui-trigger-menu-list aria-label="${escapeHtml(listLabel)}"></ui-trigger-menu-list>
        </ui-trigger-menu-content>
      </ui-trigger-menu>
    `);
    this.#menu = this.querySelector("ui-trigger-menu") as TriggerMenuElement;
    this.#list = this.querySelector("ui-trigger-menu-list")!;
    this.#message = this.querySelector("ui-trigger-menu-empty span")!;
    const menu = this.#menu;
    // `find` decides what is listed, so the menu itself filters nothing out.
    menu.triggers = [{ char: trigger, pattern: queryPattern, maxLength: maxQueryLength, filter: false, ...(queryWords ? { spaces: queryWords } : {}) }];
    menu.addEventListener("querychange", (event) => this.#fill((event as CustomEvent<{ value: string }>).detail.value));
    menu.addEventListener("openchange", (event) => {
      const { value: isOpen, reason } = (event as CustomEvent<{ value: boolean; reason: string }>).detail;
      if (isOpen) {
        window.addEventListener("keydown", this.#onKeyDown, true);
        if (this.#query === null) this.#fill("");
        return;
      }
      window.removeEventListener("keydown", this.#onKeyDown, true);
      const isUnused = this.#isAsked && this.#query === "" && reason === "escape-key";
      this.#stopSearch();
      this.#query = null;
      this.#isAsked = false;
      if (isUnused) this.#removeTrigger();
    });
    menu.addEventListener("itemselect", (event) => {
      const detail = (event as CustomEvent<{ value: string; match: { start: number; end: number }; preventDefault(): void }>).detail;
      // `insert` replaces the typed text itself, through a command, so the menu inserts nothing.
      detail.preventDefault();
      const controller = this.controller;
      const item = this.#items.get(detail.value);
      const query = controller && typedQuery(controller, detail.match);
      if (controller && item !== undefined && query) this.insert(controller, item, query);
    });
  }

  protected update(controller: EditorController, _change?: EditorChange): void {
    const menus = menusOf.get(controller) ?? [];
    if (!menus.includes(this)) menusOf.set(controller, [...menus, this]);
    if (isReadOnly(controller)) {
      if (this.#menu.open) this.#menu.api.setOpen(false);
      this.#menu.editor = undefined;
    } else if (!this.#menu.editor) this.connectSurface(controller);
  }

  /** When nothing was found there is nothing to choose: Enter and Tab close the menu and do what they do in the text. */
  readonly #onKeyDown = (event: KeyboardEvent): void => {
    if ((event.key !== "Enter" && event.key !== "Tab") || event.isComposing || this.#isLoading || this.#items.size > 0) return;
    if (this.surface?.contains(event.target as Node)) this.#menu.api.setOpen(false);
  };

  protected override release(): void {
    this.#stopSearch();
    if (typeof window !== "undefined") window.removeEventListener("keydown", this.#onKeyDown, true);
    if (this.#menu) this.#menu.editor = undefined;
    const controller = this.controller;
    if (controller) menusOf.set(controller, (menusOf.get(controller) ?? []).filter((menu) => menu !== this));
  }

  protected connectSurface(controller: EditorController): void {
    const { surface } = this;
    const menu = this.#menu;
    if (!surface || !menu || isReadOnly(controller)) return;
    menu.editor = editorTextAdapter(controller, surface, { isOpen: () => menu.open, accepts: (before) => this.#accepts(controller, before) });
  }

  /** Opens the menu at the caret, with its trigger in place of `query` (the "/emoji" typed in the slash menu). */
  openInPlaceOf(query: TypedQuery | null): void {
    const controller = this.controller;
    const menu = this.#menu;
    if (!controller || !menu?.editor || !this.isOffered || !textHasFocus(controller)) return;
    this.#isAsked = true;
    if (query && isStillThere(controller, query)) menu.editor.replace(query, this.setup.trigger);
    void menu.api.open({ trigger: this.setup.trigger });
    if (!menu.open) this.#isAsked = false;
  }

  /** Lists again what fits the query typed now, after what `find` reads has changed. */
  protected refresh(): void {
    if (this.#query !== null) this.#fill(this.#query);
  }

  #accepts(controller: EditorController, before: string): boolean {
    if (!this.isOffered || isInCode(controller)) return false;
    if (this.#isAsked) return true;
    const { trigger, maxQueryLength } = this.setup;
    const recent = before.slice(-(maxQueryLength + trigger.length));
    const start = recent.lastIndexOf(trigger);
    return start >= 0 && this.opensFor(recent.slice(start + trigger.length));
  }

  /** Takes back the trigger the slash menu put in, when Escape closes the menu before anything was typed. */
  #removeTrigger(): void {
    const controller = this.controller;
    const selection = controller?.selection;
    if (!controller || selection?.kind !== "text") return;
    const end = selection.head.offset;
    const query = typedQuery(controller, { start: end - this.setup.trigger.length, end });
    if (query?.text === this.setup.trigger) this.#menu.editor?.replace(query, "");
  }

  #stopSearch(): void {
    this.#search?.abort();
    this.#search = null;
  }

  /** Lists what fits `query`. While an answer is on its way, a line says so unless earlier items still fit. */
  #fill(query: string): void {
    this.#stopSearch();
    this.#query = query;
    const search = (this.#search = new AbortController());
    const { messages } = this.setup;
    const show = (items: readonly Item[], message: string) => {
      if (search.signal.aborted) return;
      this.#isLoading = message === messages.loading;
      this.#show(items);
      this.#message.textContent = message;
      // What was typed turned out to be text. Afterwards, as ui-sdk may be in the middle of opening the list.
      if (items.length === 0 && !this.#isAsked && !this.opensFor(query)) queueMicrotask(() => this.#query === query && this.#menu.api.setOpen(false));
    };
    let found: ReturnType<typeof this.find>;
    try {
      found = this.find(query, search.signal);
    } catch {
      show([], messages.failed);
      return;
    }
    if (!(found instanceof Promise)) {
      show(found, messages.empty);
      return;
    }
    show([...this.#items.values()].filter((item) => this.staysFor(item, query)), messages.loading);
    found.then(
      (items) => show(items, messages.empty),
      () => show([], messages.failed),
    );
  }

  /** Every listing gets new elements with new values: ui-sdk counts a value twice when it is removed and added back at once. */
  #show(items: readonly Item[]): void {
    this.#items = new Map(items.map((item) => [String(++this.#lastValue), item]));
    setMarkup(
      this.#list,
      [...this.#items]
        .map(([value, item]) => `<ui-trigger-menu-item value="${value}" label="${escapeHtml(this.labelOf(item))}">${this.markupOf(item)}</ui-trigger-menu-item>`)
        .join(""),
    );
  }
}

function isStillThere(controller: EditorController, query: TypedQuery): boolean {
  return blockText(findBlock(controller.doc, query.blockId)).slice(query.start, query.end) === query.text;
}
