import { tableGrid, type EditorController } from "@molat/engine";
import "@ui-sdk/web/menu";
import { define, EditorElement, setMarkup } from "./editor-element.ts";
import { escapeHtml } from "./formatting.ts";
import { icons } from "./icons.ts";
import { markInstant } from "./input-modality.ts";
import { blockElement, focusText, screenRectOf } from "./shown-views.ts";
import { tableAtSelection, type TableAtSelection } from "./table-reading.ts";
import { visiblePart } from "./visible-part.ts";
import { canEdit, closeForReading, isReadOnly, runEdit } from "./read-only.ts";

/** One entry of the table menu: the command it runs, with the cell the selection is in. */
export interface TableMenuItem {
  readonly command: string;
  readonly label: string;
  /** Marks the entry that removes the table. */
  readonly isDanger?: true;
}

/** The table menu's entries, in order. A separator goes before each entry that starts a new group. */
export const tableMenuItems: readonly (TableMenuItem & { readonly startsGroup?: true })[] = [
  { command: "insertRowBefore", label: "Insert row above" },
  { command: "insertRowAfter", label: "Insert row below" },
  { command: "insertColumnBefore", label: "Insert column left" },
  { command: "insertColumnAfter", label: "Insert column right" },
  { command: "deleteRow", label: "Delete row", startsGroup: true },
  { command: "deleteColumn", label: "Delete column" },
  { command: "mergeCells", label: "Merge cells", startsGroup: true },
  { command: "splitCell", label: "Split cell" },
  { command: "toggleHeaderRow", label: "Header row", startsGroup: true },
  { command: "toggleHeaderColumn", label: "Header column" },
  { command: "toggleCaption", label: "Add caption" },
  { command: "deleteTable", label: "Delete table", startsGroup: true, isDanger: true },
];

/** Narrowest a column can be dragged to, in pixels. */
export const MIN_COLUMN_WIDTH = 24;
/** Most column handles drawn for one table; a wider table is resized from its menu's width commands only. */
const MAX_HANDLES = 64;
const HANDLE_WIDTH = 9;
const BUTTON_HEIGHT = 28;
/** How far, in pixels, a column edge may sit past the table's box and still get a handle (rounding at the last edge). */
const EDGE_SLACK = 1;
/** Frames the menu waits for a table it can't measure before it stays hidden until the next change. */
const MAX_UNMEASURED_FRAMES = 3;

type MenuElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

/** A drag of one column's right edge. */
interface Drag {
  readonly handle: HTMLElement;
  readonly cellId: string;
  readonly startX: number;
  readonly startWidth: number;
  /** The column's `<col>` while the view shows it, resized as a preview, and its width before the drag. */
  readonly col: HTMLElement | null;
  readonly colWidthBefore: string;
  readonly stop: AbortController;
  width: number;
}

/**
 * `<molat-table-menu>`: while the selection is in a table, a button above the table opens a menu
 * of what can be done to it (insert and delete rows and columns, merge and split cells, header
 * row and column, the caption, delete the table), and each column's right edge gets a handle to drag its width.
 * Each menu entry is enabled by `canEdit()` and is one undo step. A drag only changes the
 * column on screen until it ends, then sets the width in one step; a double-click resets it.
 * Alt+F10 in the editor moves focus into the menu, as for the bubble menu. All of it hides while the table is
 * scrolled out of view, and is back when the table is.
 */
export class MolatTableMenu extends EditorElement {
  #tools!: HTMLElement;
  #anchorBox!: HTMLElement;
  #handles!: HTMLElement;
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #content!: HTMLElement;
  #current: TableAtSelection | null = null;
  #drag: Drag | null = null;
  #frame = 0;
  /** Frames in a row the table couldn't be measured since the last change. */
  #unmeasuredFrames = 0;
  #listening: AbortController | null = null;

  protected build(): void {
    const items = tableMenuItems
      .map(
        (item) =>
          `${item.startsGroup ? "<ui-menu-separator></ui-menu-separator>" : ""}<ui-menu-item value="${item.command}"${item.isDanger ? ' class="molat-danger"' : ""}>${escapeHtml(item.label)}</ui-menu-item>`,
      )
      .join("");
    setMarkup(this, `
      <div class="molat-table-tools" hidden>
        <div class="molat-table-menu-anchor">
          <ui-menu class="molat-table-menu">
            <ui-menu-trigger>
              <button type="button" class="molat-button molat-table-menu-button" aria-label="Table options">${icons.table}${icons.chevronDown}</button>
            </ui-menu-trigger>
            <ui-menu-content class="molat-menu molat-table-menu-content" aria-label="Table options" side="bottom" align="end"
              side-offset="4" collision-padding="8" final-focus="none">${items}</ui-menu-content>
          </ui-menu>
        </div>
        <div class="molat-column-handles"></div>
      </div>
    `);
    this.#tools = this.querySelector(".molat-table-tools")!;
    this.#anchorBox = this.querySelector(".molat-table-menu-anchor")!;
    this.#handles = this.querySelector(".molat-column-handles")!;
    this.#content = this.querySelector("ui-menu-content")!;
    const menu = this.#menu();

    // Pressing the button keeps focus, and so the selection, in the text.
    this.#anchorBox.addEventListener("mousedown", (event) => event.preventDefault());
    menu.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      markInstant(this.#content);
      if (value && this.controller) this.#syncItems(this.controller);
      if (!value && reason === "escape-key" && this.controller) focusText(this.controller);
    });
    menu.addEventListener("action", (event) => {
      const controller = this.controller;
      const command = String((event as CustomEvent).detail.value);
      if (!controller || !tableMenuItems.some((item) => item.command === command)) return;
      if (!canEdit(controller, command)) return;
      runEdit(controller, command);
      focusText(controller);
    });
    this.#handles.addEventListener("pointerdown", (event) => this.#startDrag(event));
    this.#handles.addEventListener("dblclick", (event) => {
      const controller = this.controller;
      const handle = (event.target as Element).closest<HTMLElement>("[data-cell-id]");
      if (!controller || !handle) return;
      event.preventDefault();
      runEdit(controller, "setColumnWidth", { width: null, cellId: handle.dataset.cellId! });
      focusText(controller);
    });
  }

  protected update(controller: EditorController): void {
    if (!this.#listening) {
      const events = (this.#listening = new AbortController());
      const relayout = () => this.#scheduleLayout();
      // The page or any scrolling box inside it moving the table; scroll events don't bubble, so capture them.
      window.addEventListener("scroll", relayout, { capture: true, passive: true, signal: events.signal });
      window.addEventListener("resize", relayout, { signal: events.signal });
    }
    this.#current = isReadOnly(controller) ? null : tableAtSelection(controller.doc, controller.selection);
    if (!this.#current) {
      this.#tools.hidden = true;
      this.#cancelDrag();
      closeForReading(controller, this.#menu(), this.#content);
      this.#handles.replaceChildren();
      return;
    }
    if (this.#menu().open) this.#syncItems(controller);
    // Laid out once the view has drawn the change; the tools show when the table can be measured.
    this.#unmeasuredFrames = 0;
    this.#scheduleLayout();
  }

  protected override release(): void {
    this.#listening?.abort();
    this.#listening = null;
    this.#cancelDrag();
    if (this.#frame) cancelAnimationFrame(this.#frame);
    this.#frame = 0;
  }

  /** Opens the menu and moves focus into it, when the selection is in a table. Returns whether it did. */
  focusFloatingMenu(): boolean {
    // The key can come before the frame that puts the button at the table.
    if (this.#frame) this.#relayout();
    if (!this.#current || this.#tools.hidden) return false;
    markInstant(this.#content, true);
    void this.#menu().api.open();
    return true;
  }

  #menu(): MenuElement {
    return this.querySelector("ui-menu") as MenuElement;
  }

  /** Enables each entry the controller says can run now. */
  #syncItems(controller: EditorController): void {
    const hasCaption = this.#current?.table.children?.some((child) => child.type === "table_caption") === true;
    for (const item of this.#content.querySelectorAll<HTMLElement>("ui-menu-item")) {
      const command = item.getAttribute("value")!;
      item.toggleAttribute("disabled", !canEdit(controller, command));
      if (command === "toggleCaption") item.textContent = hasCaption ? "Remove caption" : "Add caption";
    }
  }

  /** Lays out again after the view has drawn the change: the controller tells its listeners first. */
  #scheduleLayout(): void {
    const layout = () => {
      this.#frame = 0;
      this.#relayout();
    };
    if (this.#frame) return;
    if (typeof requestAnimationFrame === "undefined") return layout();
    this.#frame = requestAnimationFrame(layout);
  }

  #relayout(): void {
    if (this.controller && this.#current && !this.#drag) this.#layout(this.controller, this.#current);
  }

  /**
   * Puts the menu button above the table and a handle on each column's right edge that is inside
   * the part of the table's box that shows (a wide table scrolls, and so may the text box; edges
   * scrolled out of view get no handle). Reads every rect first, then writes styles, so the page lays out
   * once, and once more when the tools appear: the button has no width before.
   */
  #layout(controller: EditorController, at: TableAtSelection): void {
    const rect = screenRectOf(controller, at.table.id);
    if (!rect) {
      // Not drawn yet (the view may hear of the change after this element): try again next frame, a few times.
      this.#tools.hidden = true;
      if (this.#unmeasuredFrames++ < MAX_UNMEASURED_FRAMES) this.#scheduleLayout();
      return;
    }
    this.#unmeasuredFrames = 0;
    const element = blockElement(controller, at.table.id);
    // One without a size isn't laid out, so nothing can tell.
    const isSized = element !== null && element.getBoundingClientRect().height > 0;
    const visible = isSized ? visiblePart(element) : null;
    if (isSized && !visible) {
      this.#hideOutOfView(controller);
      return;
    }
    // The table from left to right, without what is scrolled out of view.
    const left = Math.max(rect.x, visible?.left ?? rect.x);
    const right = Math.min(rect.x + rect.width, visible?.right ?? window.innerWidth);
    const wanted: { cellId: string; x: number; width: number }[] = [];
    const grid = tableGrid(at.table);
    if (grid.ok) {
      const done = new Set<number>();
      for (const cell of grid.value.cells) {
        if (cell.colspan !== 1 || done.has(cell.column) || wanted.length >= MAX_HANDLES) continue;
        const cellRect = screenRectOf(controller, cell.block.id);
        if (!cellRect) continue;
        done.add(cell.column);
        const edge = cellRect.x + cellRect.width;
        if (edge < left - EDGE_SLACK || edge > right + EDGE_SLACK) continue;
        wanted.push({ cellId: cell.block.id, x: edge, width: cellRect.width });
      }
    }

    // The top of a table that is partly scrolled away: the button stays on the part that shows.
    const isTopCut = visible !== null && visible.top > rect.y;
    const top = Math.max(rect.y, visible?.top ?? rect.y);
    const bottom = Math.min(rect.y + rect.height, visible?.bottom ?? Infinity);

    this.#tools.hidden = false;
    // When only a sliver of the table's end shows, the button starts where the sliver does.
    this.#anchorBox.style.left = `${Math.max(left > rect.x ? left : 0, right - this.#anchorBox.offsetWidth)}px`;
    this.#anchorBox.style.top = `${Math.max(4, isTopCut ? visible!.top + 4 : rect.y - BUTTON_HEIGHT - 2)}px`;
    const handles = [...this.#handles.children] as HTMLElement[];
    while (handles.length > wanted.length) handles.pop()!.remove();
    wanted.forEach((column, index) => {
      let handle = handles[index];
      if (!handle) {
        handle = this.ownerDocument.createElement("div");
        handle.className = "molat-column-handle";
        this.#handles.append(handle);
      }
      handle.dataset.cellId = column.cellId;
      handle.dataset.width = String(column.width);
      handle.style.left = `${column.x - HANDLE_WIDTH / 2}px`;
      handle.style.top = `${top}px`;
      handle.style.height = `${bottom - top}px`;
    });
  }

  /** The table was scrolled away. Focus on the button or in the menu goes to the text, which doesn't scroll for it. */
  #hideOutOfView(controller: EditorController): void {
    if (this.#tools.hidden) return;
    const hadFocus = this.#tools.contains((this.getRootNode() as Document | ShadowRoot).activeElement);
    closeForReading(controller, this.#menu(), this.#content);
    this.#tools.hidden = true;
    if (hadFocus) focusText(controller);
  }

  #startDrag(event: Event): void {
    const pointer = event as PointerEvent;
    const controller = this.controller;
    const handle = (pointer.target as Element).closest<HTMLElement>("[data-cell-id]");
    if (!controller || !handle || pointer.button !== 0 || this.#drag) return;
    pointer.preventDefault();
    try {
      handle.setPointerCapture?.(pointer.pointerId);
    } catch {
      // A pointer that is already gone: the drag simply gets no more events.
    }
    const cellId = handle.dataset.cellId!;
    const grid = this.#current ? tableGrid(this.#current.table) : null;
    const column = grid?.ok ? grid.value.columns[grid.value.placeOfCell(cellId)?.column ?? -1] : undefined;
    const col = column ? blockElement(controller, column.id) : null;
    const stop = new AbortController();
    const drag: Drag = {
      handle,
      cellId,
      startX: pointer.clientX,
      startWidth: Number(handle.dataset.width),
      col,
      colWidthBefore: col?.style.width ?? "",
      stop,
      width: Number(handle.dataset.width),
    };
    this.#drag = drag;
    handle.toggleAttribute("data-dragging", true);
    const { signal } = stop;
    handle.addEventListener("pointermove", (move) => this.#moveDrag(drag, move as PointerEvent), { signal });
    handle.addEventListener("pointerup", () => this.#endDrag(drag), { signal });
    handle.addEventListener("pointercancel", () => this.#cancelDrag(), { signal });
    // The pointer has focus' attention, not the handle: Escape is heard on the page. It only
    // cancels the drag; the editor doesn't also get it (there, Escape selects the cell).
    this.ownerDocument.addEventListener(
      "keydown",
      (key) => {
        if (key.key !== "Escape") return;
        key.preventDefault();
        key.stopPropagation();
        this.#cancelDrag();
      },
      { signal, capture: true },
    );
  }

  /** Shows the new width on screen only: no transaction is made until the drag ends. */
  #moveDrag(drag: Drag, event: PointerEvent): void {
    drag.width = Math.max(MIN_COLUMN_WIDTH, Math.round(drag.startWidth + event.clientX - drag.startX));
    if (drag.col) drag.col.style.width = `${drag.width}px`;
    drag.handle.style.transform = `translateX(${drag.width - drag.startWidth}px)`;
  }

  /** Sets the width in one undo step. */
  #endDrag(drag: Drag): void {
    const controller = this.controller;
    this.#finishDrag(drag, false);
    if (!controller || drag.width === drag.startWidth) return;
    const result = runEdit(controller, "setColumnWidth", { width: drag.width, cellId: drag.cellId });
    if (!result.ok && drag.col) drag.col.style.width = drag.colWidthBefore;
    focusText(controller);
    this.#scheduleLayout();
  }

  #cancelDrag(): void {
    if (this.#drag) this.#finishDrag(this.#drag, true);
  }

  #finishDrag(drag: Drag, isRestoring: boolean): void {
    drag.stop.abort();
    this.#drag = null;
    drag.handle.removeAttribute("data-dragging");
    drag.handle.style.transform = "";
    // The view draws the saved width itself; a cancelled drag puts back what was there.
    if (isRestoring && drag.col) drag.col.style.width = drag.colWidthBefore;
  }
}

define("molat-table-menu", MolatTableMenu);

declare global {
  interface HTMLElementTagNameMap {
    "molat-table-menu": MolatTableMenu;
  }
}
