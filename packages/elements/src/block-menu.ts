import { calloutTone, calloutTones, contentsDepth, findBlock, findPlace, type Block, type BlockId, type Doc, type EditorController, type Rect, type Selection } from "@molat/engine";
import "@ui-sdk/web/menu";
import { define, EditorElement, setMarkup } from "./editor-element.ts";
import { escapeHtml } from "./formatting.ts";
import { icons } from "./icons.ts";
import { imageOptions } from "./image-options.ts";
import { markInstant } from "./input-modality.ts";
import { canEdit, closeForReading, isReadOnly, runEdit } from "./read-only.ts";
import { blockElement, focusText, isInText, screenRectOf } from "./shown-views.ts";

/** What someone can set on a kind of block, in its options menu. */
export interface BlockOptions {
  /** The menu's name: "Callout options". */
  readonly label: string;
  /** Settings of which one is always chosen, such as a callout's tone. */
  readonly choices: { readonly label: string; readonly values: readonly { readonly value: string; readonly label: string }[] };
  /** The value `block` has now. */
  chosen(block: Block): string;
  /** The command that gives `block` the value. */
  choose(block: Block, value: string): BlockAction;
  /** What is changed on the block itself or in a field of its own, such as an image's caption. */
  readonly edits?: readonly BlockEdit[];
  /** Loads what does those edits, the first time a block of the kind is selected. */
  readonly loadTools?: () => Promise<(menu: MolatBlockMenu) => BlockTools>;
  /** The part of the block's element the button sits on, as a selector, when that isn't all of it. */
  readonly drawnIn?: string;
  /** The edit a click on this part of the block starts, or null. */
  editAt?(target: Element): string | null;
  /** Takes the block away, and keeps what is in it if it holds blocks. */
  readonly remove: { readonly label: string; action(block: Block): BlockAction };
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
  start(edit: string): void;
}

const calloutOptions: BlockOptions = {
  label: "Callout options",
  choices: { label: "Style", values: Object.entries(calloutTones).map(([value, label]) => ({ value, label })) },
  chosen: (block) => calloutTone(block.attrs),
  choose: (block, tone) => ({ command: "toggleContainer", args: { type: "callout", attrs: { tone }, containerId: block.id } }),
  remove: { label: "Remove callout, keep text", action: (block) => ({ command: "toggleContainer", args: { type: "callout", containerId: block.id } }) },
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
  },
  chosen: (block) => String(contentsDepth(block.attrs)),
  choose: (block, depth) => ({ command: "setBlockAttrs", args: { blockId: block.id, attrs: { depth: Number(depth) } } }),
  // The menu shows only while the table of contents is the one block selected.
  remove: { label: "Remove table of contents", action: () => ({ command: "deleteSelection", args: {} }) },
};

/** The kinds of block with an options menu. */
const optionsOfType: ReadonlyMap<string, BlockOptions> = new Map([["callout", calloutOptions], ["image", imageOptions], ["table_of_contents", contentsOptions]]);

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
/** A picture smaller than this has the button beside it, where it doesn't cover the picture's handles. */
const ROOM_FOR_BUTTON = 88;
/** Frames the menu waits for a block it can't measure before it stays hidden until the next change. */
const MAX_UNMEASURED_FRAMES = 3;

type MenuElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

/**
 * `<molat-block-menu>`: while the selection is in a block with settings of its own, such as a callout,
 * a button in the block's top corner opens a menu of them. Each entry is one undo step.
 * Alt+F10 in the editor moves focus into the menu, and Escape gives it back to the text.
 */
export class MolatBlockMenu extends EditorElement {
  #anchorBox!: HTMLElement;
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #content!: HTMLElement;
  #current: { readonly block: Block; readonly options: BlockOptions } | null = null;
  /** The options the menu's entries were written for. */
  #written: BlockOptions | null = null;
  #frame = 0;
  /** Frames in a row the block couldn't be measured since the last change. */
  #unmeasuredFrames = 0;
  #listening: AbortController | null = null;
  readonly #tools = new Map<BlockOptions, BlockTools>();
  /** The edit chosen in the menu, started once the menu has closed. */
  #chosenEdit: string | null = null;
  /** The current block's element, kept while it is in the page. */
  #element: HTMLElement | null = null;

  protected build(): void {
    setMarkup(this, `
      <div class="molat-block-menu-anchor" hidden>
        <ui-menu class="molat-block-menu">
          <ui-menu-trigger>
            <button type="button" class="molat-button molat-block-menu-button" aria-label="Block options">${icons.more}</button>
          </ui-menu-trigger>
          <ui-menu-content class="molat-menu molat-block-menu-content" side="bottom" align="end" side-offset="4" collision-padding="8" final-focus="none"></ui-menu-content>
        </ui-menu>
      </div>
    `);
    this.#anchorBox = this.querySelector(".molat-block-menu-anchor")!;
    this.#content = this.querySelector("ui-menu-content")!;
    const menu = this.#menu();

    // Pressing the button keeps focus, and so the selection, in the text.
    this.#anchorBox.addEventListener("mousedown", (event) => event.preventDefault());
    menu.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      markInstant(this.#content);
      if (value) this.#syncEntries();
      if (!value && reason === "escape-key" && this.controller) focusText(this.controller);
      const edit = this.#chosenEdit;
      this.#chosenEdit = null;
      if (!value && edit) void this.#start(edit);
    });
    // ui-sdk's events don't bubble; the group is written later, so it is heard on the way down.
    this.#content.addEventListener(
      "valuechange",
      (event) => {
        const value = String((event as CustomEvent).detail.value);
        const at = this.#current;
        if (at?.options.choices.values.some((choice) => choice.value === value)) this.#run(at.options.choose(at.block, value));
      },
      { capture: true },
    );
    menu.addEventListener("action", (event) => {
      const at = this.#current;
      const { value } = (event as CustomEvent).detail;
      if (at && value === "remove") this.#run(at.options.remove.action(at.block));
      else if (at?.options.edits?.some((edit) => edit.value === value)) this.#chosenEdit = value;
    });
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
    for (const [options, tools] of this.#tools) if (options !== this.#current?.options) tools.show(null);
    if (!this.#current) {
      this.#anchorBox.hidden = true;
      closeForReading(controller, this.#menu(), this.#content);
      return;
    }
    // Another block's settings: an open menu would silently change what it acts on.
    if (before !== undefined && before !== this.#current.block.id) closeForReading(controller, this.#menu(), this.#content);
    this.#syncEntries();
    void this.#toolsOf(this.#current.options);
    // Laid out once the view has drawn the change; the button shows when the block can be measured.
    this.#unmeasuredFrames = 0;
    this.#scheduleLayout();
  }

  protected override release(): void {
    this.#listening?.abort();
    this.#listening = null;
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

  async #start(edit: string): Promise<void> {
    const at = this.#current;
    const tools = at && (await this.#toolsOf(at.options));
    if (at?.block.id !== this.#current?.block.id) return;
    this.relayout();
    tools?.start(edit);
  }

  /** Opens the menu and moves focus into it, when the selection is in a block with options. Returns whether it did. */
  focusFloatingMenu(): boolean {
    if (!this.#current || this.#anchorBox.hidden) return false;
    markInstant(this.#content, true);
    void this.#menu().api.open();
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

  #menu(): MenuElement {
    return this.querySelector("ui-menu") as MenuElement;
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
    if (this.#written !== options) {
      this.#written = options;
      const values = options.choices.values
        .map(({ value, label }) => `<ui-menu-radio-item value="${escapeHtml(value)}" close-on-select>${escapeHtml(label)}<ui-menu-item-indicator>${icons.check}</ui-menu-item-indicator></ui-menu-radio-item>`)
        .join("");
      setMarkup(this.#content, `
        <ui-menu-radio-group value="${escapeHtml(options.chosen(block))}">
          <ui-menu-group-label>${escapeHtml(options.choices.label)}</ui-menu-group-label>${values}
        </ui-menu-radio-group>
        <ui-menu-separator></ui-menu-separator>
        ${(options.edits ?? []).map(({ value }) => `<ui-menu-item value="${value}"></ui-menu-item>`).join("")}
        <ui-menu-item value="remove">${escapeHtml(options.remove.label)}</ui-menu-item>
      `);
      this.#content.setAttribute("aria-label", options.label);
      this.querySelector(".molat-block-menu-button")!.setAttribute("aria-label", options.label);
    }
    this.#content.querySelector("ui-menu-radio-group")!.setAttribute("value", options.chosen(block));
    for (const item of this.#content.querySelectorAll("ui-menu-radio-item")) {
      const { command, args } = options.choose(block, item.getAttribute("value")!);
      item.toggleAttribute("disabled", !canEdit(controller, command, args));
    }
    for (const { value, label, isOffered } of options.edits ?? []) {
      const item = this.#content.querySelector<HTMLElement>(`ui-menu-item[value="${value}"]`)!;
      item.textContent = label(block);
      item.hidden = isOffered?.(this) === false;
    }
    const removal = options.remove.action(block);
    this.#content.querySelector('ui-menu-item[value="remove"]')!.toggleAttribute("disabled", !canEdit(controller, removal.command, removal.args));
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

  /** Puts the button in the block's top end corner; past the top of the window while the block is taller than what shows of it. */
  #layout(controller: EditorController, { block, options }: { readonly block: Block; readonly options: BlockOptions }): void {
    const { id } = block;
    let rect: Rect | null = screenRectOf(controller, id);
    if (rect && options.drawnIn) {
      if (!isInText(controller, this.#element) || this.#element?.dataset.blockId !== id) this.#element = blockElement(controller, id);
      const drawn = this.#element?.querySelector(options.drawnIn)?.getBoundingClientRect();
      if (drawn?.width) rect = drawn;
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
    const end = Math.min(rect.x + rect.width, window.innerWidth);
    this.#anchorBox.dataset.block = block.type;
    const isBeside = options.drawnIn !== undefined && Math.min(rect.width, rect.height) < ROOM_FOR_BUTTON && end + INSET + BUTTON_SIZE <= window.innerWidth;
    this.#anchorBox.style.left = `${isBeside ? end + INSET : Math.max(0, end - BUTTON_SIZE - INSET)}px`;
    this.#anchorBox.style.top = `${rect.y + INSET}px`;
  }
}

define("molat-block-menu", MolatBlockMenu);

declare global {
  interface HTMLElementTagNameMap {
    "molat-block-menu": MolatBlockMenu;
  }
}
