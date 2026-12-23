import type { EditorController, Selection } from "@molat/engine";
import "@ui-sdk/web/popover";
import "@ui-sdk/web/toggle";
import "@ui-sdk/web/toolbar";
import "@ui-sdk/web/tooltip";
import { hasSelectedText } from "./doc-reading.ts";
import { closeForReading, isReadOnly } from "./read-only.ts";
import { define, EditorElement, findCommentPopover, findLinkPopover, uniqueId, setMarkup } from "./editor-element.ts";
import {
  commentButtonHtml,
  commentHint,
  connectControls,
  connectTooltip,
  linkButtonHtml,
  linkHint,
  markHints,
  markTogglesHtml,
  syncMarkToggles,
  tooltipHtml,
} from "./formatting.ts";
import { selectionAnchor } from "./selection-anchor.ts";
import { isPointerDown, markInstant, onPointerRelease } from "./input-modality.ts";
import { focusText, screenRectOf } from "./shown-views.ts";

type PopoverElement = HTMLElement & {
  open: boolean;
  api: { open(options?: { anchor?: unknown }): Promise<unknown>; close(): boolean };
};

/**
 * `<molat-bubble-menu>`: formatting buttons that float above a text selection.
 * It opens once a non-empty selection settles (after the pointer is released),
 * follows the selection, and closes when the selection collapses.
 */
export class MolatBubbleMenu extends EditorElement {
  #disconnectControls: (() => void) | null = null;
  #stopWaitingForPointer: (() => void) | null = null;
  /** The selection the person dismissed the menu over, so it stays closed until the selection moves. */
  #dismissedOver: string | null = null;

  readonly #anchor = selectionAnchor(() => this.controller);
  // Held from the start: without top-layer support ui-sdk moves open content to <body>.
  #content!: HTMLElement;

  protected build(): void {
    const tooltipId = uniqueId("molat-bubble-tip");
    setMarkup(this, `
      <ui-popover class="molat-bubble-menu">
        <ui-popover-content class="molat-popup molat-bubble-menu-content" aria-label="Text formatting"
          initial-focus="none" final-focus="none" side="top" side-offset="8" collision-padding="8">
          <ui-toolbar class="molat-bar" aria-label="Text formatting">
            ${markTogglesHtml(tooltipId)}
            <ui-toolbar-separator data-link-control hidden></ui-toolbar-separator>
            ${linkButtonHtml(tooltipId)}
            ${commentButtonHtml(tooltipId)}
          </ui-toolbar>
        </ui-popover-content>
      </ui-popover>
      ${tooltipHtml(tooltipId)}
    `);
    connectTooltip(this, tooltipId, { ...markHints, link: linkHint, comment: commentHint });
    this.#content = this.querySelector("ui-popover-content")!;

    const popover = this.#popover();
    // ui-sdk focuses a toolbar toggle when it's pressed, even with the pointer, and the
    // press then hands focus back to the editor. That isn't the person leaving the menu.
    let isPressing = false;
    this.#content.addEventListener(
      "pointerdown",
      () => {
        isPressing = true;
        // Cleared after the click and the microtask that refocuses the editor.
        const stop = onPointerRelease(() => {
          stop();
          setTimeout(() => (isPressing = false));
        });
      },
      { capture: true },
    );
    // Escape in the toolbar gives the text focus back before the menu closes, so the selection stays as it was.
    this.#content.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.defaultPrevented && this.controller) focusText(this.controller);
    });
    popover.addEventListener("openchange", (event) => {
      const { value, reason } = (event as CustomEvent).detail;
      if (!value && reason === "focus-out" && isPressing) {
        event.preventDefault();
        return;
      }
      if (!value && reason !== "imperative") markInstant(this.#content);
      // Escape from inside the menu gives the text focus back; the selection is untouched.
      if (!value && reason === "escape-key" && this.controller && this.#content.contains(this.#content.ownerDocument.activeElement)) {
        focusText(this.controller);
      }
      if (!value && reason !== "imperative" && this.controller) {
        this.#dismissedOver = selectionKey(this.controller.selection);
      }
    });
    // The link and comment popovers take over from the bubble menu.
    this.#content.addEventListener(
      "click",
      (event) => {
        if (!(event.target as Element).closest('ui-toolbar-button[data-action="link"], ui-toolbar-button[data-action="comment"]')) return;
        // Step aside at once, so only the link popover animates in this spot.
        markInstant(this.#content, true);
        popover.api.close();
      },
      { capture: true },
    );
  }

  protected update(controller: EditorController): void {
    this.#disconnectControls ??= connectControls(this.#content, () => this.controller, this);
    this.#stopWaitingForPointer ??= onPointerRelease(() => this.controller && this.#place(this.controller));
    syncMarkToggles(this.#content, controller, this);
    this.#place(controller);
  }

  protected override release(): void {
    this.#disconnectControls?.();
    this.#disconnectControls = null;
    this.#stopWaitingForPointer?.();
    this.#stopWaitingForPointer = null;
  }

  /**
   * Moves focus into the menu's toolbar (arrow keys then move between its buttons), when the menu is showing.
   * Returns whether it did.
   */
  focusFloatingMenu(): boolean {
    if (!this.#popover()?.open) return false;
    markInstant(this.#content, true);
    (this.#content.querySelector("ui-toolbar") as (HTMLElement & { api: { focus(): void } }) | null)?.api.focus();
    return true;
  }

  #popover(): PopoverElement {
    return this.querySelector("ui-popover") as PopoverElement;
  }

  #place(controller: EditorController): void {
    const popover = this.#popover();
    const selection = controller.selection;
    const key = selectionKey(selection);
    if (this.#dismissedOver !== null && this.#dismissedOver !== key) this.#dismissedOver = null;

    const shows =
      hasSelectedText(controller.doc, selection) &&
      !isReadOnly(controller) &&
      screenRectOf(controller, selection) !== null &&
      this.#dismissedOver === null &&
      !linkPopoverIsOpen(this) &&
      !commentPopoverIsComposing(this);
    if (!shows) {
      if (popover.open) {
        markInstant(this.#content);
        if (isReadOnly(controller)) closeForReading(controller, popover, this.#content);
        else popover.api.close();
      }
      return;
    }
    // Wait until a drag that's still making the selection ends.
    if (isPointerDown()) return;
    // Opened by Shift+Arrow: no entrance animation.
    if (!popover.open) markInstant(this.#content);
    // Opening again while open moves the menu to the selection's new place.
    void popover.api.open({ anchor: this.#anchor });
  }
}

function selectionKey(selection: Selection): string {
  return JSON.stringify(selection);
}

function linkPopoverIsOpen(element: Element): boolean {
  const popover = findLinkPopover(element) as (Element & { isEditing?: boolean }) | null;
  return popover?.isEditing === true;
}

function commentPopoverIsComposing(element: Element): boolean {
  return (findCommentPopover(element, undefined, false) as (Element & { isComposing?: boolean }) | null)?.isComposing === true;
}

define("molat-bubble-menu", MolatBubbleMenu);

declare global {
  interface HTMLElementTagNameMap {
    "molat-bubble-menu": MolatBubbleMenu;
  }
}
