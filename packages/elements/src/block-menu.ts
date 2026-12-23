import { calloutTone, calloutTones, COLUMNS, findBlock, findPlace, type Block, type BlockId, type Doc, type EditorController, type Selection } from "@molat/engine";
import "@ui-sdk/web/menu";
import { define, EditorElement, setMarkup } from "./editor-element.ts";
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
  readonly choices: { readonly label: string; readonly values: readonly { readonly value: string; readonly label: string }[] };
  /** The value `block` has now. */
  chosen(block: Block): string;
  /** The command that gives `block` the value. */
  choose(block: Block, value: string): BlockAction;
  /** Takes the block away and keeps what is in it. */
  readonly remove: { readonly label: string; action(block: Block): BlockAction };
  /** Whether the button sits above the block, which has text up to its corner. */
  readonly isAbove?: boolean;
}

interface BlockAction {
  readonly command: string;
  readonly args: Readonly<Record<string, unknown>>;
}

const calloutOptions: BlockOptions = {
  label: "Callout options",
  choices: { label: "Style", values: Object.entries(calloutTones).map(([value, label]) => ({ value, label })) },
  chosen: (block) => calloutTone(block.attrs),
  choose: (block, tone) => ({ command: "toggleContainer", args: { type: "callout", attrs: { tone }, containerId: block.id } }),
  remove: { label: "Remove callout, keep text", action: (block) => ({ command: "toggleContainer", args: { type: "callout", containerId: block.id } }) },
};

const columnsOptions: BlockOptions = {
  label: "Column options",
  choices: { label: "Columns", values: [2, 3, 4].map((count) => ({ value: String(count), label: `${count} columns` })) },
  chosen: (block) => String(block.children?.length),
  choose: (block, count) => ({ command: "setColumns", args: { count: Number(count), columnsId: block.id } }),
  remove: { label: "Remove columns, keep text", action: (block) => ({ command: "setColumns", args: { count: 1, columnsId: block.id } }) },
  isAbove: true,
};

/** The kinds of block with an options menu. */
const optionsOfType: ReadonlyMap<string, BlockOptions> = new Map([["callout", calloutOptions], [COLUMNS, columnsOptions]]);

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
      if (at && (event as CustomEvent).detail.value === "remove") this.#run(at.options.remove.action(at.block));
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
    if (!this.#current) {
      this.#anchorBox.hidden = true;
      closeForReading(controller, this.#menu(), this.#content);
      return;
    }
    // Another block's settings: an open menu would silently change what it acts on.
    if (before !== undefined && before !== this.#current.block.id) closeForReading(controller, this.#menu(), this.#content);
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
    markInstant(this.#content, true);
    void this.#menu().api.open();
    return true;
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
    const removal = options.remove.action(block);
    this.#content.querySelector("ui-menu-item")!.toggleAttribute("disabled", !canEdit(controller, removal.command, removal.args));
  }

  /** Lays out again after the view has drawn the change: the controller tells its listeners first. */
  #scheduleLayout(): void {
    const layout = () => {
      this.#frame = 0;
      if (this.controller && this.#current) this.#layout(this.controller, this.#current);
    };
    if (this.#frame) return;
    if (typeof requestAnimationFrame === "undefined") return layout();
    this.#frame = requestAnimationFrame(layout);
  }

  /** Puts the button in the block's top end corner, or above it; past the top of the window while the block is taller than what shows of it. */
  #layout(controller: EditorController, { block, options }: { readonly block: Block; readonly options: BlockOptions }): void {
    const rect = screenRectOf(controller, block.id);
    if (!rect) {
      this.#anchorBox.hidden = true;
      if (this.#unmeasuredFrames++ < MAX_UNMEASURED_FRAMES) this.#scheduleLayout();
      return;
    }
    this.#unmeasuredFrames = 0;
    this.#anchorBox.hidden = false;
    const end = Math.min(rect.x + rect.width, window.innerWidth);
    this.#anchorBox.style.left = `${Math.max(0, end - BUTTON_SIZE - (options.isAbove ? 0 : INSET))}px`;
    this.#anchorBox.style.top = `${options.isAbove ? Math.max(4, rect.y - BUTTON_SIZE - INSET) : rect.y + INSET}px`;
  }
}

define("molat-block-menu", MolatBlockMenu);

declare global {
  interface HTMLElementTagNameMap {
    "molat-block-menu": MolatBlockMenu;
  }
}
