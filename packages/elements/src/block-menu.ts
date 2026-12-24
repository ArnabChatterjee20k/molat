import { calloutTone, calloutTones, COLUMNS, contentLength, contentsDepth, findBlock, findPlace, type Attrs, type Block, type BlockId, type Doc, type EditorController, type Point, type Rect, type Selection } from "@molat/engine";
import { codeLanguageOf, codeLanguages } from "@molat/view";
import "@ui-sdk/web/combobox";
import "@ui-sdk/web/menu";
import { define, EditorElement, setMarkup, uniqueId } from "./editor-element.ts";
import { escapeHtml } from "./formatting.ts";
import { icons } from "./icons.ts";
import { imageOptions } from "./image-options.ts";
import { markInstant } from "./input-modality.ts";
import { mediaOptions } from "./media-options.ts";
import { canEdit, closeForReading, isReadOnly, runEdit } from "./read-only.ts";
import { blockElement, focusText, isInText, screenRectOf } from "./shown-views.ts";

/** What someone can set on a kind of block, in its options menu. */
export interface BlockOptions {
  /** The menu's name: "Callout options". */
  readonly label: string;
  /** Settings of which one is always chosen, such as a callout's tone. */
  readonly choices?: {
    readonly label: string;
    readonly values: readonly BlockChoice[];
    /** The value `block` has now. */
    chosen(block: Block): string;
    /** The command that gives `block` the value. */
    choose(block: Block, value: string): BlockAction;
  };
  /** What is changed on the block itself or in a field of its own, such as an image's caption. */
  readonly edits?: readonly BlockEdit[];
  /** Loads what does those edits, the first time a block of the kind is selected. */
  readonly loadTools?: () => Promise<(menu: MolatBlockMenu) => BlockTools>;
  /** The part of the block's element the button sits on, as a selector, when that isn't all of it. */
  readonly drawnIn?: string;
  /** The edit a click on this part of the block starts, or null. */
  editAt?(target: Element): string | null;
  /** Whether the button sits above the block, which has text up to its corner. */
  readonly isAbove?: boolean;
  /** Takes the block away, and keeps what is in it if it holds blocks. */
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
  readonly args: Readonly<Record<string, unknown>>;
}

interface BlockEdit {
  readonly value: string;
  label(block: Block): string;
  /** Whether the page has what the edit needs. Without it, the edit is always offered. */
  isOffered?(menu: MolatBlockMenu): boolean;
  /** The field in the block's tools that the edit moves the focus to. */
  readonly field?: EditField;
  /** Does the edit, when that doesn't take the block's tools. */
  start?(menu: MolatBlockMenu, block: Block): void;
}

interface EditField {
  readonly label: string;
  /** The text it starts with. It sets the attr named by the edit's value. Left out when nothing is typed in it. */
  text?(attrs: Attrs | undefined): string;
  /** Whether leaving it saves what is typed, not only Enter. */
  readonly savesWhenLeft?: boolean;
}

/** The block a menu is for, and its element in the text. */
export interface ShownBlock {
  readonly block: Block;
  readonly element: HTMLElement;
}

/** What works on a block beside its menu, such as an image's resize handles. */
export interface BlockTools {
  /** Puts the tools on the block, or away. Called after every change, scroll and resize. */
  show(shown: ShownBlock | null): void;
  /** Starts an edit. Its field goes on from what was `typed` before the tools were there, if that isn't its `defaultValue` still. */
  start(edit: string, typed?: HTMLTextAreaElement): void;
}

const calloutOptions: BlockOptions = {
  label: "Callout options",
  choices: {
    label: "Style",
    values: Object.entries(calloutTones).map(([value, label]) => ({ value, label })),
    chosen: (block) => calloutTone(block.attrs),
    choose: (block, tone) => ({ command: "toggleContainer", args: { type: "callout", attrs: { tone }, containerId: block.id } }),
  },
  remove: { label: "Remove callout, keep text", action: (block) => ({ command: "toggleContainer", args: { type: "callout", containerId: block.id } }) },
};

const PLAIN_TEXT = "text";

const codeOptions: BlockOptions = {
  label: "Code language",
  choices: {
    label: "Language",
    values: codeLanguages.map(({ id, label, aliases }) => ({ value: id, label, keywords: [id, ...aliases] })),
    chosen: ({ attrs }) => codeLanguageOf(attrs?.language)?.id ?? (typeof attrs?.language === "string" && attrs.language !== "" ? attrs.language : PLAIN_TEXT),
    choose: ({ id, attrs }, value) => {
      const { language: _language, ...others } = attrs ?? {};
      return { command: "setBlockType", args: { type: "code_block", attrs: value === PLAIN_TEXT ? others : { ...others, language: value }, blockId: id } };
    },
  },
  search: { label: "Search languages", nothingFound: "No language found." },
};

const contentsOptions: BlockOptions = {
  label: "Table of contents options",
  choices: {
    label: "Headings listed",
    values: [
      { value: "1", label: "Heading 1" },
      { value: "2", label: "Headings 1 and 2" },
      { value: "3", label: "Headings 1 to 3" },
      { value: "6", label: "All headings" },
    ],
    chosen: (block) => String(contentsDepth(block.attrs)),
    choose: (block, depth) => ({ command: "setBlockAttrs", args: { blockId: block.id, attrs: { depth: Number(depth) } } }),
  },
  // The menu shows only while the table of contents is the one block selected.
  remove: { label: "Remove table of contents", action: () => ({ command: "deleteSelection", args: {} }) },
};

const columnsOptions: BlockOptions = {
  label: "Column options",
  choices: {
    label: "Columns",
    values: [2, 3, 4].map((count) => ({ value: String(count), label: `${count} columns` })),
    chosen: (block) => String(block.children?.length),
    choose: (block, count) => ({ command: "setColumns", args: { count: Number(count), columnsId: block.id } }),
  },
  remove: { label: "Remove columns, keep text", action: (block) => ({ command: "setColumns", args: { count: 1, columnsId: block.id } }) },
  isAbove: true,
};

/** The kinds of block with an options menu. */
const optionsOfType: ReadonlyMap<string, BlockOptions> = new Map([["callout", calloutOptions], ["code_block", codeOptions], [COLUMNS, columnsOptions], ["image", imageOptions], ["table_of_contents", contentsOptions], ...mediaOptions]);

/** The innermost block around the selection that has options, or null. Walks up from the selection, so it costs the selection's depth. */
export function blockWithOptions(doc: Doc, selection: Selection): { readonly block: Block; readonly options: BlockOptions } | null {
  const id = selection.kind === "text" ? selection.head.blockId : selection.blockIds[0];
  // Several selected blocks are no one image's.
  const isSeveral = selection.kind === "blocks" && selection.blockIds.length > 1;
  for (let current: BlockId | null | undefined = id; current != null; current = findPlace(doc, current)?.parentId) {
    const block = findBlock(doc, current);
    const options = block && optionsOfType.get(block.type);
    if (options && !(isSeveral && current === id && !block.children)) return { block, options };
  }
  return null;
}

const BUTTON_SIZE = 28;
/** How far the button sits from the block's top and end edges. */
const INSET = 6;
/** Longest part of a value no choice has a name for that is shown. */
const MAX_SHOWN_VALUE = 40;
/** A picture smaller than this has the button beside it, where it doesn't cover the picture's handles. */
const ROOM_FOR_BUTTON = 88;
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

/** The start of the first text that shows after a block without text, or the end of the last one before it. */
function caretBeside(controller: EditorController, id: BlockId): Point | null {
  const isShown = (block: Block) => blockElement(controller, block.id)?.checkVisibility?.() ?? true;
  const before: Block[] = [];
  const pending = [...controller.doc.blocks].reverse();
  let isAfter = false;
  while (pending.length > 0) {
    const block = pending.pop()!;
    if (block.id === id) isAfter = true;
    else if (block.content && !isAfter) before.push(block);
    else if (block.content && isShown(block)) return { blockId: block.id, offset: 0 };
    if (block.children) for (let i = block.children.length - 1; i >= 0; i--) pending.push(block.children[i]!);
  }
  const last = before.reverse().find(isShown);
  return last ? { blockId: last.id, offset: contentLength(last.content!) } : null;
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
  readonly #tools = new Map<BlockOptions, BlockTools>();
  /** The edit chosen in the menu, started once the menu has closed. */
  #chosenEdit: string | null = null;
  /** Takes what is typed for an edit until the tools with its own field have loaded: it must not reach the document. */
  #earlyField: HTMLTextAreaElement | null = null;
  /** The current block's element, kept while it is in the page. */
  #element: HTMLElement | null = null;

  protected build(): void {
    const searchButtonId = uniqueId("molat-block-search-button");
    setMarkup(this, `
      <div class="molat-block-menu-anchor" hidden>
        <ui-menu class="molat-block-menu" modal="false">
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
      if (at?.options.choices && this.#written?.choices.some((choice) => choice.value === value)) this.#run(at.options.choices.choose(at.block, value as string));
    };
    this.#menu.addEventListener("openchange", (event) => {
      const { value, reason, event: cause } = (event as CustomEvent).detail;
      markInstant(this.#menuContent);
      if (value) this.#syncEntries();
      const edit = this.#chosenEdit;
      this.#chosenEdit = null;
      if (value) return;
      // The menu gives the focus to nothing as it closes. Without a field to go to, or Tab to go on, it is the text's again.
      const chosen = this.#current?.options.edits?.find((entry) => entry.value === edit);
      const hadFocus = this.#menuContent.contains((this.getRootNode() as Document | ShadowRoot).activeElement);
      if (hadFocus && !chosen?.field && !chosen?.start && reason !== "focus-out" && this.controller) focusText(this.controller);
      // Also when the press came before the menu had taken the focus.
      if (reason === "outside-press") this.#settleAfterPress(cause);
      if (edit) void this.#start(edit);
    });
    // ui-sdk's events don't bubble; the group is written later, so it is heard on the way down.
    this.#menuContent.addEventListener("valuechange", (event) => choose((event as CustomEvent).detail.value), { capture: true });
    this.#menu.addEventListener("action", (event) => {
      const at = this.#current;
      const { value } = (event as CustomEvent).detail;
      if (at?.options.remove && value === "remove") this.#run(at.options.remove.action(at.block));
      else if (at?.options.edits?.some((edit) => edit.value === value)) this.#chosenEdit = value;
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

  /**
   * The press that closes the menu goes on to what was pressed, which takes the focus. On the empty page nothing does: the
   * caret goes after the block, as someone who pressed elsewhere doesn't mean to type over it.
   */
  #settleAfterPress(closing: Event | undefined): void {
    const { controller, ownerDocument: page } = this;
    const id = this.#current?.block.id;
    const settle = () => {
      const isFocusLost = !page.activeElement || page.activeElement === page.body;
      // Text of the page someone selected stays selected.
      if (!isFocusLost || !controller || controller !== this.controller || id === undefined || id !== this.#current?.block.id || page.getSelection()?.toString()) return;
      const caret = controller.selection.kind === "blocks" && caretBeside(controller, id);
      if (caret) controller.apply({ ops: [], actor: controller.actor, selectionAfter: { kind: "text", anchor: caret, head: caret }, addToHistory: false });
      focusText(controller);
    };
    // A finger closes the menu once its tap is over. A mouse does as it goes down, so its press is still to end.
    if (closing?.type !== "pointerdown") return void setTimeout(settle);
    const press = new AbortController();
    const options = { capture: true, signal: press.signal };
    for (const type of ["pointerdown", "pointercancel"]) window.addEventListener(type, () => press.abort(), options);
    window.addEventListener("mouseup", () => {
      press.abort();
      // Once the page has handled the click too.
      setTimeout(settle);
    }, options);
  }

  protected update(controller: EditorController): void {
    if (!this.#listening) {
      const events = (this.#listening = new AbortController());
      const relayout = () => this.#scheduleLayout();
      // The page or any scrolling box inside it moving the block; scroll events don't bubble, so capture them.
      window.addEventListener("scroll", relayout, { capture: true, passive: true, signal: events.signal });
      window.addEventListener("resize", relayout, { signal: events.signal });
      // A picture takes its size once it has loaded.
      window.addEventListener("load", relayout, { capture: true, signal: events.signal });
      window.addEventListener("click", ({ target }) => {
        const edit = target instanceof Element && this.controller && isInText(this.controller, target) ? this.#current?.options.editAt?.(target) : null;
        if (edit) void this.#start(edit);
      }, { signal: events.signal });
    }
    const before = this.#current?.block.id;
    this.#current = isReadOnly(controller) ? null : blockWithOptions(controller.doc, controller.selection);
    // Another block's settings: an open menu would silently change what it acts on.
    if (before !== this.#current?.block.id) {
      closeForReading(controller, this.#menu, this.#menuContent);
      closeForReading(controller, this.#search, this.#searchContent);
      if (this.#dropEarlyField()) focusText(controller);
    }
    for (const [options, tools] of this.#tools) if (options !== this.#current?.options) tools.show(null);
    if (!this.#current) {
      this.#anchorBox.hidden = true;
      return;
    }
    this.#syncEntries();
    void this.#toolsOf(this.#current.options);
    // Laid out once the view has drawn the change; the button shows when the block can be measured.
    this.#unmeasuredFrames = 0;
    this.#scheduleLayout();
  }

  protected override release(): void {
    this.#listening?.abort();
    this.#listening = null;
    this.#dropEarlyField();
    for (const tools of this.#tools.values()) tools.show(null);
    if (this.#frame) cancelAnimationFrame(this.#frame);
    this.#frame = 0;
  }

  /** Puts the button and the block's tools where the block is now. */
  relayout(): void {
    if (this.controller && this.#current) this.#layout(this.controller, this.#current);
  }

  async #toolsOf(options: BlockOptions): Promise<BlockTools | undefined> {
    if (!this.#tools.has(options) && options.loadTools) {
      // Without a connection the menu still works; the next change to the page tries again.
      const create = await options.loadTools().catch(() => null);
      if (create && !this.#tools.has(options)) this.#tools.set(options, create(this));
      this.#scheduleLayout();
    }
    return this.#tools.get(options);
  }

  async #start(value: string): Promise<void> {
    const at = this.#current;
    const edit = at?.options.edits?.find((edit) => edit.value === value);
    if (at && edit?.start) return edit.start(this, at.block);
    const opened = at && edit?.field && !this.#tools.has(at.options) ? this.#openEarlyField(at.block, value, edit.field) : null;
    const tools = at && (await this.#toolsOf(at.options));
    if (at?.block.id !== this.#current?.block.id) return;
    if (!opened) {
      this.relayout();
      tools?.start(value);
      return;
    }
    const early = opened.field;
    if (!tools) {
      // Left meanwhile, perhaps for another edit's field.
      if (this.#earlyField !== early) return;
      early.dataset.isAlone = "true";
      // Tab was the last key, pressed while its field could still come.
      if (early.dataset.isTabbed) return opened.leave(true);
      // What is typed can still be saved with Enter. With nothing to type there is nothing to wait for.
      if (early.readOnly && this.#dropEarlyField() && this.controller) focusText(this.controller);
      return;
    }
    const handOver = () => {
      // Left, or let go, meanwhile.
      if (this.#earlyField !== early) return;
      // In another tab or window: moving the focus sends no events until the person is back.
      if (!this.ownerDocument.hasFocus()) return early.addEventListener("focus", handOver, { once: true });
      // Taking the focus would cut short a word an input method is still composing. The next one can start right after it.
      if (early.dataset.isComposing) return early.addEventListener("compositionend", () => setTimeout(handOver), { once: true });
      this.relayout();
      this.#earlyField = null;
      // A popover takes the focus a moment later; until then the keys still go here.
      early.addEventListener("blur", () => early.remove());
      tools.start(value, early);
      if (!early.matches(":focus")) early.remove();
    };
    handOver();
  }

  /**
   * Opens an unseen field in place of the edit's own, with the same text, and moves the focus there. `leave` takes it
   * away, with or without saving, and moves the focus to the text.
   */
  #openEarlyField({ id, attrs }: Block, attr: string, { label, text, savesWhenLeft }: EditField): { field: HTMLTextAreaElement; leave(saves: boolean): void } {
    this.#dropEarlyField();
    const field = this.ownerDocument.createElement("textarea");
    const before = text?.(attrs) ?? "";
    // Tells the tools whether anything was typed.
    field.defaultValue = before;
    // As in the field that follows: typing replaces an alt text or a name, and adds to a caption.
    field.setSelectionRange(savesWhenLeft ? before.length : 0, before.length);
    field.readOnly = !text;
    field.setAttribute("aria-label", label);
    const line = this.controller && attr === "caption" && blockElement(this.controller, id)?.querySelector("figcaption");
    const { left, top, width, height } = (line || this.#anchorBox).getBoundingClientRect();
    Object.assign(field.style, { position: "fixed", left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px`, margin: "0", border: "0", padding: "0", opacity: "0", pointerEvents: "none" });
    // Typing again after Tab, the person is still in the field.
    for (const type of ["input", "compositionstart"]) field.addEventListener(type, () => delete field.dataset.isTabbed);
    const end = (saves: boolean) => {
      if (this.#earlyField !== field) return;
      this.#dropEarlyField();
      const typed = field.value.replace(/\s+/g, " ").trim();
      if (saves && typed !== before && this.controller) runEdit(this.controller, "setBlockAttrs", { blockId: id, attrs: { [attr]: typed || null } });
    };
    const leave = (saves: boolean) => {
      end(saves);
      if (this.controller) focusText(this.controller);
    };
    field.addEventListener("compositionstart", () => (field.dataset.isComposing = "true"));
    field.addEventListener("compositionend", () => delete field.dataset.isComposing);
    field.addEventListener("blur", () => {
      // Still the active element: only the window lost the focus.
      if ((field.getRootNode() as Document | ShadowRoot).activeElement !== field) end(!!savesWhenLeft);
    });
    field.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      // Tab would leave a popover's field before there is anything in it to go to. If it never comes, Tab leaves and saves.
      if (event.key === "Tab" && !savesWhenLeft) {
        if (field.dataset.isAlone) return end(true);
        field.dataset.isTabbed = "true";
        return event.preventDefault();
      }
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.preventDefault();
      if (this.#earlyField !== field) return;
      leave(event.key === "Enter" || !!savesWhenLeft);
    });
    this.append(field);
    this.#earlyField = field;
    field.focus({ preventScroll: true });
    return { field, leave };
  }

  /** Takes the field away without saving. Returns whether there was one. */
  #dropEarlyField(): boolean {
    const field = this.#earlyField;
    // First: taking away a field with the focus blurs it, which can save.
    this.#earlyField = null;
    field?.remove();
    return !!field;
  }

  /** Opens the menu and moves focus into it, when the selection is in a block with options. Returns whether it did. */
  focusFloatingMenu(): boolean {
    // The key can come before the frame that puts the button at the block.
    if (this.#frame) this.relayout();
    if (!this.#current || this.#anchorBox.hidden) return false;
    markInstant(this.#current.options.search ? this.#searchContent : this.#menuContent, true);
    void (this.#current.options.search ? this.#search : this.#menu).api.open();
    return true;
  }

  /** Whether the selection is nearer to this menu's block than to a table: an image in a cell, not a callout around the table. */
  get isWithinTable(): boolean {
    if (!this.controller || !this.#current) return false;
    const { doc, selection } = this.controller;
    let id: BlockId | null | undefined = selection.kind === "text" ? selection.head.blockId : selection.blockIds[0];
    for (; id != null; id = findPlace(doc, id)?.parentId) {
      if (id === this.#current.block.id) return true;
      if (findBlock(doc, id)?.type === "table") return false;
    }
    return false;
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
    const chosen = options.choices?.chosen(block);
    const values = options.choices?.values ?? [];
    // A value from elsewhere that isn't among the choices is one of them while the block has it.
    const choices = options.search && chosen !== undefined && !values.some(({ value }) => value === chosen) ? [{ value: chosen, label: shortened(chosen) }, ...values] : values;
    const isWritten = this.#written?.options === options && this.#written.choices.length === choices.length && this.#written.choices[0]?.value === choices[0]?.value;
    if (!isWritten) {
      this.#written = { options, choices };
      this.#menu.hidden = !!options.search;
      this.#search.hidden = !options.search;
      if (options.search) this.#writeSearch(options, options.search, choices);
      else this.#writeMenu(options, choices);
    }
    if (options.search && chosen !== undefined) {
      const { label } = choices.find(({ value }) => value === chosen)!;
      if (this.#search.value !== chosen) this.#search.value = chosen;
      this.querySelector(".molat-block-search-value")!.textContent = label;
      this.querySelector(".molat-block-search-button")!.setAttribute("aria-label", `${options.label}: ${label}`);
      return;
    }
    if (chosen !== undefined) this.#menuContent.querySelector("ui-menu-radio-group")!.setAttribute("value", chosen);
    for (const item of this.#menuContent.querySelectorAll("ui-menu-radio-item")) {
      const { command, args } = options.choices!.choose(block, item.getAttribute("value")!);
      item.toggleAttribute("disabled", !canEdit(controller, command, args));
    }
    for (const { value, label, isOffered } of options.edits ?? []) {
      const item = this.#menuContent.querySelector<HTMLElement>(`ui-menu-item[value="${value}"]`)!;
      item.textContent = label(block);
      item.hidden = isOffered?.(this) === false;
    }
    const removal = options.remove?.action(block);
    if (removal) this.#menuContent.querySelector('ui-menu-item[value="remove"]')!.toggleAttribute("disabled", !canEdit(controller, removal.command, removal.args));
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
    const actions = [
      ...(options.edits ?? []).map(({ value }) => `<ui-menu-item value="${escapeHtml(value)}"></ui-menu-item>`),
      ...(options.remove ? [`<ui-menu-item value="remove">${escapeHtml(options.remove.label)}</ui-menu-item>`] : []),
    ].join("");
    const group = options.choices && `<ui-menu-radio-group>
        <ui-menu-group-label>${escapeHtml(options.choices.label)}</ui-menu-group-label>${items}
      </ui-menu-radio-group>`;
    setMarkup(this.#menuContent, [group, actions].filter(Boolean).join("<ui-menu-separator></ui-menu-separator>"));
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
    this.#searchContent.querySelector("ui-combobox-list")!.setAttribute("aria-label", options.choices!.label);
    this.#searchContent.querySelector("ui-combobox-empty")!.textContent = nothingFound;
    const input = this.#searchContent.querySelector("input")!;
    input.placeholder = label;
    input.setAttribute("aria-label", label);
  }

  /** Lays out again after the view has drawn the change: the controller tells its listeners first. */
  #scheduleLayout(): void {
    const layout = () => {
      this.#frame = 0;
      this.relayout();
    };
    if (this.#frame) return;
    if (typeof requestAnimationFrame === "undefined") return layout();
    this.#frame = requestAnimationFrame(layout);
  }

  /** Puts the button in the block's top end corner, or above it; past the top of the window while the block is taller than what shows of it. */
  #layout(controller: EditorController, { block, options }: { readonly block: Block; readonly options: BlockOptions }): void {
    const { id } = block;
    let rect: Rect | null = screenRectOf(controller, id);
    if (rect && options.loadTools) {
      if (!isInText(controller, this.#element) || this.#element?.dataset.blockId !== id) this.#element = blockElement(controller, id);
      const drawn = options.drawnIn && this.#element?.querySelector(options.drawnIn)?.getBoundingClientRect();
      if (drawn && drawn.width) rect = drawn;
    }
    const tools = this.#tools.get(options);
    tools?.show(rect && this.#element?.dataset.blockId === id ? { block, element: this.#element } : null);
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
    this.#anchorBox.dataset.block = block.type;
    // In the middle of a block one line high, such as a file.
    const isLine = block.type === "file_download" || (!isSearch && options.drawnIn === undefined && rect.height < 2 * BUTTON_SIZE);
    const isBeside = !isLine && options.drawnIn !== undefined && Math.min(rect.width, rect.height) < ROOM_FOR_BUTTON && end + INSET + BUTTON_SIZE <= window.innerWidth;
    this.#anchorBox.style.left = `${isBeside ? end + INSET : Math.max(0, end - (isSearch ? this.#anchorBox.offsetWidth + INSET : BUTTON_SIZE + (options.isAbove ? 0 : INSET)))}px`;
    this.#anchorBox.style.top = `${options.isAbove ? Math.max(4, rect.y - BUTTON_SIZE - INSET) : rect.y + (isSearch ? -BUTTON_SIZE / 2 : isLine ? Math.max(0, (rect.height - BUTTON_SIZE) / 2) : INSET)}px`;
  }
}

define("molat-block-menu", MolatBlockMenu);

declare global {
  interface HTMLElementTagNameMap {
    "molat-block-menu": MolatBlockMenu;
  }
}
