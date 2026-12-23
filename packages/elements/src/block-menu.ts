import { calloutTone, calloutTones, findBlock, findPlace, type Attrs, type Block, type BlockId, type Doc, type EditorController, type Selection } from "@molat/engine";
import { codeLanguageOf, codeLanguages } from "@molat/view";
import "@ui-sdk/web/combobox";
import "@ui-sdk/web/menu";
import { define, EditorElement, setMarkup, uniqueId } from "./editor-element.ts";
import { escapeHtml } from "./formatting.ts";
import { icons } from "./icons.ts";
import { markInstant } from "./input-modality.ts";
import { canEdit, closeForReading, isReadOnly, runEdit } from "./read-only.ts";
import { focusText, screenRectOf } from "./shown-views.ts";

/** What someone can set on a kind of block, in its options menu. */
export interface BlockOptions {
  /** The menu's name: "Callout options". */
  readonly label: string;
  /** Settings of which one is always chosen, such as a callout's tone. */
  readonly choices: { readonly label: string; readonly values: readonly BlockChoice[] };
  /** The value `block` has now. */
  chosen(block: Block): string;
  /** The command that gives `block` the value. */
  choose(block: Block, value: string): BlockAction;
  /** Takes the block away and keeps what is in it. */
  readonly remove?: { readonly label: string; action(block: Block): BlockAction };
  /** For more choices than a menu can hold: they show in a list with a search field, and the button names the chosen one. */
  readonly search?: { readonly label: string; readonly nothingFound: string };
}

interface BlockChoice {
  readonly value: string;
  readonly label: string;
  /** Other names it is found by. */
  readonly keywords?: readonly string[];
}

interface BlockAction {
  readonly command: string;
  readonly args: { readonly type: string; readonly attrs?: Attrs; readonly containerId?: BlockId; readonly blockId?: BlockId };
}

const calloutOptions: BlockOptions = {
  label: "Callout options",
  choices: { label: "Style", values: Object.entries(calloutTones).map(([value, label]) => ({ value, label })) },
  chosen: (block) => calloutTone(block.attrs),
  choose: (block, tone) => ({ command: "toggleContainer", args: { type: "callout", attrs: { tone }, containerId: block.id } }),
  remove: { label: "Remove callout, keep text", action: (block) => ({ command: "toggleContainer", args: { type: "callout", containerId: block.id } }) },
};

const PLAIN_TEXT = "text";

const codeOptions: BlockOptions = {
  label: "Code language",
  choices: { label: "Language", values: codeLanguages.map(({ id, label, aliases }) => ({ value: id, label, keywords: [id, ...aliases] })) },
  chosen: ({ attrs }) => codeLanguageOf(attrs?.language)?.id ?? (typeof attrs?.language === "string" && attrs.language !== "" ? attrs.language : PLAIN_TEXT),
  choose: ({ id, attrs }, value) => {
    const { language: _language, ...others } = attrs ?? {};
    return { command: "setBlockType", args: { type: "code_block", attrs: value === PLAIN_TEXT ? others : { ...others, language: value }, blockId: id } };
  },
  search: { label: "Search languages", nothingFound: "No language found." },
};

/** The kinds of block with an options menu. */
const optionsOfType: ReadonlyMap<string, BlockOptions> = new Map([["callout", calloutOptions], ["code_block", codeOptions]]);

/** The innermost block around the selection that has options, or null. Walks up from the selection, so it costs the selection's depth. */
export function blockWithOptions(doc: Doc, selection: Selection): { readonly block: Block; readonly options: BlockOptions } | null {
  const id = selection.kind === "text" ? selection.head.blockId : selection.blockIds[0];
  for (let current: BlockId | null | undefined = id; current != null; current = findPlace(doc, current)?.parentId) {
    const block = findBlock(doc, current);
    const options = block && optionsOfType.get(block.type);
    if (options) return { block, options };
  }
  return null;
}

const BUTTON_SIZE = 28;
/** How far the button sits from the block's top and end edges. */
const INSET = 6;
/** Longest part of a value no choice has a name for that is shown. */
const MAX_SHOWN_VALUE = 40;
/** Frames the menu waits for a block it can't measure before it stays hidden until the next change. */
const MAX_UNMEASURED_FRAMES = 3;

type PopupElement = HTMLElement & {
  open: boolean;
  api: { open(): Promise<unknown>; close(): boolean };
};
const shortened = (value: string): string => (value.length > MAX_SHOWN_VALUE ? `${value.slice(0, MAX_SHOWN_VALUE)}…` : value);

type SearchElement = PopupElement & { value: unknown; query: string; filter?: unknown };

/** Whether a choice in the search list matches what is typed: its label, or the start of another of its names. */
function matchesSearch(item: { readonly label: string; readonly keywords?: readonly string[] }, query: string): boolean {
  const typed = query.trim().toLowerCase();
  return item.label.toLowerCase().includes(typed) || (item.keywords ?? []).some((name) => name.startsWith(typed));
}

/**
 * `<molat-block-menu>`: while the selection is in a block with settings of its own, such as a callout or
 * a code block, a button in the block's top corner opens a menu of them. Each entry is one undo step.
 * Alt+F10 in the editor moves focus into the menu, and Escape gives it back to the text.
 */
export class MolatBlockMenu extends EditorElement {
  #anchorBox!: HTMLElement;
  #menu!: PopupElement;
  #search!: SearchElement;
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #menuContent!: HTMLElement;
  #searchContent!: HTMLElement;
  #current: { readonly block: Block; readonly options: BlockOptions } | null = null;
  /** The options and choices the entries were written for. */
  #written: { readonly options: BlockOptions; readonly choices: readonly BlockChoice[] } | null = null;
  #frame = 0;
  /** Frames in a row the block couldn't be measured since the last change. */
  #unmeasuredFrames = 0;
  #listening: AbortController | null = null;

  protected build(): void {
    const searchButtonId = uniqueId("molat-block-search-button");
    setMarkup(this, `
      <div class="molat-block-menu-anchor" hidden>
        <ui-menu class="molat-block-menu">
          <ui-menu-trigger>
            <button type="button" class="molat-button molat-block-menu-button" aria-label="Block options">${icons.more}</button>
          </ui-menu-trigger>
          <ui-menu-content class="molat-menu molat-block-menu-content" side="bottom" align="end" side-offset="4" collision-padding="8" final-focus="none"></ui-menu-content>
        </ui-menu>
        <ui-combobox class="molat-block-search" auto-highlight="always" hidden>
          <ui-combobox-trigger>
            <button type="button" id="${searchButtonId}" class="molat-button molat-block-search-button"><span class="molat-block-search-value"></span>${icons.chevronDown}</button>
          </ui-combobox-trigger>
          <ui-combobox-content class="molat-menu molat-block-search-content" anchor="#${searchButtonId}" side="bottom" align="end" side-offset="4" collision-padding="8" hidden>
            <ui-combobox-input><input class="molat-block-search-input" aria-label="Search" autofocus autocomplete="off" autocapitalize="off" spellcheck="false" /></ui-combobox-input>
            <ui-combobox-empty></ui-combobox-empty>
            <ui-combobox-list></ui-combobox-list>
          </ui-combobox-content>
        </ui-combobox>
      </div>
    `);
    this.#anchorBox = this.querySelector(".molat-block-menu-anchor")!;
    this.#menu = this.querySelector("ui-menu")!;
    this.#search = this.querySelector("ui-combobox")!;
    this.#menuContent = this.querySelector("ui-menu-content")!;
    this.#searchContent = this.querySelector("ui-combobox-content")!;
    this.#search.filter = matchesSearch;

    // Pressing the button or an entry keeps focus, and so the selection, where it is.
    this.#anchorBox.addEventListener("mousedown", (event) => {
      if (!(event.target as Element).closest("input")) event.preventDefault();
    });
    const choose = (value: unknown) => {
      const at = this.#current;
      if (at && this.#written?.choices.some((choice) => choice.value === value)) this.#run(at.options.choose(at.block, value as string));
    };
    this.#menu.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      markInstant(this.#menuContent);
      if (value) this.#syncEntries();
      if (!value && reason === "escape-key" && this.controller) focusText(this.controller);
    });
    // ui-sdk's events don't bubble; the group is written later, so it is heard on the way down.
    this.#menuContent.addEventListener("valuechange", (event) => choose((event as CustomEvent).detail.value), { capture: true });
    this.#menu.addEventListener("action", (event) => {
      const at = this.#current;
      if (at?.options.remove && (event as CustomEvent).detail.value === "remove") this.#run(at.options.remove.action(at.block));
    });
    this.#search.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      markInstant(this.#searchContent);
      if (value) {
        this.#syncEntries();
        this.#search.query = "";
        // Once the list is shown: the chosen entry can be far down it.
        requestAnimationFrame(() => this.#showChosen());
      } else if ((reason === "escape-key" || reason === "item-press") && this.controller) focusText(this.controller);
    });
    this.#search.addEventListener("valuechange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      if (reason === "item-press") choose(value);
    });
  }

  protected update(controller: EditorController): void {
    if (!this.#listening) {
      const events = (this.#listening = new AbortController());
      const relayout = () => this.#scheduleLayout();
      // The page or any scrolling box inside it moving the block; scroll events don't bubble, so capture them.
      window.addEventListener("scroll", relayout, { capture: true, passive: true, signal: events.signal });
      window.addEventListener("resize", relayout, { signal: events.signal });
    }
    const before = this.#current?.block.id;
    this.#current = isReadOnly(controller) ? null : blockWithOptions(controller.doc, controller.selection);
    // Another block's settings: an open menu would silently change what it acts on.
    if (before !== this.#current?.block.id) {
      closeForReading(controller, this.#menu, this.#menuContent);
      closeForReading(controller, this.#search, this.#searchContent);
    }
    if (!this.#current) {
      this.#anchorBox.hidden = true;
      return;
    }
    this.#syncEntries();
    // Laid out once the view has drawn the change; the button shows when the block can be measured.
    this.#unmeasuredFrames = 0;
    this.#scheduleLayout();
  }

  protected override release(): void {
    this.#listening?.abort();
    this.#listening = null;
    if (this.#frame) cancelAnimationFrame(this.#frame);
    this.#frame = 0;
  }

  /** Opens the menu and moves focus into it, when the selection is in a block with options. Returns whether it did. */
  focusFloatingMenu(): boolean {
    if (!this.#current || this.#anchorBox.hidden) return false;
    markInstant(this.#current.options.search ? this.#searchContent : this.#menuContent, true);
    void (this.#current.options.search ? this.#search : this.#menu).api.open();
    return true;
  }

  #run({ command, args }: BlockAction): void {
    const controller = this.controller;
    if (!controller) return;
    runEdit(controller, command, args);
    focusText(controller);
  }

  /** Shows the current block's options, which of them it has, and which can be used now. */
  #syncEntries(): void {
    const controller = this.controller;
    const at = this.#current;
    if (!controller || !at) return;
    const { block, options } = at;
    const chosen = options.chosen(block);
    const { values } = options.choices;
    // A value from elsewhere that isn't among the choices is one of them while the block has it.
    const choices = options.search && !values.some(({ value }) => value === chosen) ? [{ value: chosen, label: shortened(chosen) }, ...values] : values;
    const isWritten = this.#written?.options === options && this.#written.choices.length === choices.length && this.#written.choices[0]!.value === choices[0]!.value;
    if (!isWritten) {
      this.#written = { options, choices };
      this.#menu.hidden = !!options.search;
      this.#search.hidden = !options.search;
      if (options.search) this.#writeSearch(options, options.search, choices);
      else this.#writeMenu(options, choices);
    }
    if (options.search) {
      const { label } = choices.find(({ value }) => value === chosen)!;
      if (this.#search.value !== chosen) this.#search.value = chosen;
      this.querySelector(".molat-block-search-value")!.textContent = label;
      this.querySelector(".molat-block-search-button")!.setAttribute("aria-label", `${options.label}: ${label}`);
      return;
    }
    this.#menuContent.querySelector("ui-menu-radio-group")!.setAttribute("value", chosen);
    for (const item of this.#menuContent.querySelectorAll("ui-menu-radio-item")) {
      const { command, args } = options.choose(block, item.getAttribute("value")!);
      item.toggleAttribute("disabled", !canEdit(controller, command, args));
    }
    const removal = options.remove?.action(block);
    if (removal) this.#menuContent.querySelector("ui-menu-item")!.toggleAttribute("disabled", !canEdit(controller, removal.command, removal.args));
  }

  /** Scrolls the search list, and nothing around it, until the chosen entry is in its middle. */
  #showChosen(): void {
    const list = this.#searchContent.querySelector("ui-combobox-list")!;
    const chosen = list.querySelector("ui-combobox-item[data-selected]")?.getBoundingClientRect();
    const box = list.getBoundingClientRect();
    if (chosen) list.scrollTop += (chosen.top + chosen.bottom - box.top - box.bottom) / 2;
  }

  #writeMenu(options: BlockOptions, choices: readonly BlockChoice[]): void {
    const items = choices
      .map(({ value, label }) => `<ui-menu-radio-item value="${escapeHtml(value)}" close-on-select>${escapeHtml(label)}<ui-menu-item-indicator>${icons.check}</ui-menu-item-indicator></ui-menu-radio-item>`)
      .join("");
    const removal = options.remove ? `<ui-menu-separator></ui-menu-separator><ui-menu-item value="remove">${escapeHtml(options.remove.label)}</ui-menu-item>` : "";
    setMarkup(this.#menuContent, `
      <ui-menu-radio-group>
        <ui-menu-group-label>${escapeHtml(options.choices.label)}</ui-menu-group-label>${items}
      </ui-menu-radio-group>${removal}
    `);
    this.#menuContent.setAttribute("aria-label", options.label);
    this.querySelector(".molat-block-menu-button")!.setAttribute("aria-label", options.label);
  }

  #writeSearch(options: BlockOptions, { label, nothingFound }: NonNullable<BlockOptions["search"]>, choices: readonly BlockChoice[]): void {
    const items = choices
      .map((choice) => {
        const name = escapeHtml(choice.label);
        return `<ui-combobox-item value="${escapeHtml(choice.value)}" label="${name}" keywords="${escapeHtml((choice.keywords ?? []).join(","))}">${name}<ui-combobox-item-indicator>${icons.check}</ui-combobox-item-indicator></ui-combobox-item>`;
      })
      .join("");
    setMarkup(this.#searchContent.querySelector<HTMLElement>("ui-combobox-list")!, items);
    this.#searchContent.querySelector("ui-combobox-list")!.setAttribute("aria-label", options.choices.label);
    this.#searchContent.querySelector("ui-combobox-empty")!.textContent = nothingFound;
    const input = this.#searchContent.querySelector("input")!;
    input.placeholder = label;
    input.setAttribute("aria-label", label);
  }

  /** Lays out again after the view has drawn the change: the controller tells its listeners first. */
  #scheduleLayout(): void {
    const layout = () => {
      this.#frame = 0;
      if (this.controller && this.#current) this.#layout(this.controller, this.#current.block.id);
    };
    if (this.#frame) return;
    if (typeof requestAnimationFrame === "undefined") return layout();
    this.#frame = requestAnimationFrame(layout);
  }

  /** Puts the button in the block's top end corner; past the top of the window while the block is taller than what shows of it. */
  #layout(controller: EditorController, id: BlockId): void {
    const rect = screenRectOf(controller, id);
    if (!rect) {
      this.#anchorBox.hidden = true;
      if (this.#unmeasuredFrames++ < MAX_UNMEASURED_FRAMES) this.#scheduleLayout();
      return;
    }
    this.#unmeasuredFrames = 0;
    this.#anchorBox.hidden = false;
    const isSearch = !!this.#current?.options.search;
    const end = Math.min(rect.x + rect.width, window.innerWidth);
    // The search's button is as wide as its value and sits across the block's top edge, clear of the first line.
    this.#anchorBox.style.left = `${Math.max(0, end - (isSearch ? this.#anchorBox.offsetWidth + INSET : BUTTON_SIZE + INSET))}px`;
    this.#anchorBox.style.top = `${rect.y + (isSearch ? -BUTTON_SIZE / 2 : INSET)}px`;
  }
}

define("molat-block-menu", MolatBlockMenu);

declare global {
  interface HTMLElementTagNameMap {
    "molat-block-menu": MolatBlockMenu;
  }
}
