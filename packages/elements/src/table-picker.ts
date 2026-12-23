import type { EditorController, RunOptions } from "@molat/engine";
import "@ui-sdk/web/popover";
import "@ui-sdk/web/toolbar";
import { define, EditorElement, setMarkup } from "./editor-element.ts";
import { icons } from "./icons.ts";
import { markInstant } from "./input-modality.ts";
import { selectionAnchor } from "./selection-anchor.ts";
import { focusText } from "./shown-views.ts";
import { canEdit, closeForReading, isReadOnly, runEdit } from "./read-only.ts";

/** Most rows and columns the picker offers. */
export const PICKER_ROWS = 8;
export const PICKER_COLUMNS = 10;

/** How many rows and columns a table would have. */
export interface TableSize {
  readonly rows: number;
  readonly columns: number;
}

/** The size the picker starts on each time it opens. */
export const defaultTableSize: TableSize = { rows: 3, columns: 3 };

/** `size` moved by an arrow key, kept between 1 and the picker's edges. Other keys leave it as it is. */
export function sizeAfterKey(size: TableSize, key: string): TableSize {
  const clamp = (value: number, max: number) => Math.min(max, Math.max(1, value));
  if (key === "ArrowRight") return { rows: size.rows, columns: clamp(size.columns + 1, PICKER_COLUMNS) };
  if (key === "ArrowLeft") return { rows: size.rows, columns: clamp(size.columns - 1, PICKER_COLUMNS) };
  if (key === "ArrowDown") return { rows: clamp(size.rows + 1, PICKER_ROWS), columns: size.columns };
  if (key === "ArrowUp") return { rows: clamp(size.rows - 1, PICKER_ROWS), columns: size.columns };
  return size;
}

type PopoverElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

/**
 * `<molat-table-picker>`: a button that opens a grid of cells. Hover (or the arrow keys) chooses the
 * table's rows and columns, a click (or Enter) inserts it with a header row, in one undo step.
 * The popover grows from its button, and opens without animation from the keyboard.
 * With the `popup-only` attribute it has no button: `openAt` opens it beside something else (the slash menu).
 * Set its `controller`; `<molat-toolbar>` does so for its own.
 */
export class MolatTablePicker extends EditorElement {
  protected static override readonly isPart = true;
  #size: TableSize = defaultTableSize;
  /** Run options for the next insert, set by `openAt` (the slash menu's removal of "/table"). */
  #runOptions: RunOptions = {};
  /** Whether `openAt` opened the grid: it follows the keyboard, so it never animates. */
  #isAtCaret = false;
  readonly #anchor = selectionAnchor(() => this.controller);
  #grid!: HTMLElement;
  #label!: HTMLElement;
  #content!: HTMLElement;

  /** The size the grid is showing. */
  get size(): TableSize {
    return this.#size;
  }

  /** Whether the grid is open. */
  get isOpen(): boolean {
    return this.#popover().open;
  }

  protected build(): void {
    const isPopupOnly = this.hasAttribute("popup-only");
    const trigger = isPopupOnly
      ? ""
      : `<ui-toolbar-button class="molat-table-picker-button"><ui-popover-trigger><button type="button" class="molat-button" aria-label="Insert table">${icons.table}</button></ui-popover-trigger></ui-toolbar-button>`;
    const cells: string[] = [];
    for (let row = 1; row <= PICKER_ROWS; row++) {
      for (let column = 1; column <= PICKER_COLUMNS; column++) {
        cells.push(`<span class="molat-table-grid-cell" data-row="${row}" data-column="${column}"></span>`);
      }
    }
    setMarkup(this, `
      <ui-popover class="molat-table-picker">
        ${trigger}
        <ui-popover-content class="molat-popup molat-table-picker-content" aria-label="Insert table"
          initial-focus="[data-autofocus]" final-focus="none" side="bottom" side-offset="6" collision-padding="8">
          <div class="molat-table-grid" data-autofocus tabindex="0" role="grid" aria-label="Table size" style="--molat-table-columns: ${PICKER_COLUMNS}">${cells.join("")}</div>
          <p class="molat-table-size"></p>
        </ui-popover-content>
      </ui-popover>
    `);
    this.#grid = this.querySelector(".molat-table-grid")!;
    this.#label = this.querySelector(".molat-table-size")!;
    this.#content = this.querySelector("ui-popover-content")!;
    const popover = this.#popover();

    popover.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      if (!this.#isAtCaret) markInstant(this.#content);
      if (value) {
        this.#show(defaultTableSize);
        return;
      }
      this.#runOptions = {};
      this.#isAtCaret = false;
      if (reason === "escape-key" && this.controller) focusText(this.controller);
    });
    this.#grid.addEventListener("pointermove", (event) => {
      const cell = (event.target as Element).closest<HTMLElement>("[data-row]");
      if (cell) this.#show({ rows: Number(cell.dataset.row), columns: Number(cell.dataset.column) });
    });
    this.#grid.addEventListener("click", (event) => {
      const cell = (event.target as Element).closest<HTMLElement>("[data-row]");
      if (cell) this.#insert({ rows: Number(cell.dataset.row), columns: Number(cell.dataset.column) });
    });
    this.#grid.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        this.#insert(this.#size);
        return;
      }
      const next = sizeAfterKey(this.#size, event.key);
      if (next === this.#size) return;
      event.preventDefault();
      this.#show(next);
    });
    this.#show(defaultTableSize);
  }

  protected update(controller: EditorController): void {
    if (isReadOnly(controller)) closeForReading(controller, this.#popover(), this.#content);
    const button = this.querySelector("ui-toolbar-button.molat-table-picker-button");
    button?.toggleAttribute("disabled", !canEdit(controller, "insertTable", { ...this.#size, headerRow: true }));
  }

  /** Opens the grid beside the caret instead of a button, and inserts with `options` (they run in the same undo step). */
  openAt(options: RunOptions = {}): void {
    this.#runOptions = options;
    this.#isAtCaret = true;
    markInstant(this.#content, true);
    void this.#popover().api.open({ anchor: this.#anchor });
  }

  /** Closes the grid. */
  close(): void {
    this.#popover().api.close();
  }

  #popover(): PopoverElement {
    return this.querySelector("ui-popover") as PopoverElement;
  }

  #show(size: TableSize): void {
    if (size.rows === this.#size.rows && size.columns === this.#size.columns && this.#label.textContent) return;
    this.#size = size;
    for (const cell of this.#grid.querySelectorAll<HTMLElement>("[data-row]")) {
      cell.toggleAttribute("data-active", Number(cell.dataset.row) <= size.rows && Number(cell.dataset.column) <= size.columns);
    }
    this.#label.textContent = `${size.columns} × ${size.rows}`;
  }

  #insert(size: TableSize): void {
    const controller = this.controller;
    if (!controller) return;
    const result = runEdit(controller, "insertTable", { ...size, headerRow: true }, this.#runOptions);
    if (!result.ok) return;
    markInstant(this.#content);
    this.close();
    focusText(controller);
  }
}

define("molat-table-picker", MolatTablePicker);

declare global {
  interface HTMLElementTagNameMap {
    "molat-table-picker": MolatTablePicker;
  }
}
