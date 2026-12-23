// Mod+K in the text box opens the link popover, as the toolbar's Link button does.
import type { EditorController } from "@molat/engine";
import { matchesShortcut } from "@ui-sdk/core";
import { findLinkPopover } from "./editor-element.ts";
import { canEditLink, linkHint } from "./formatting.ts";

/**
 * Opens `host`'s link popover on Mod+K in `surface`. With no popover for this editor the key is left to
 * the browser; where no link can go it is still taken, so it never jumps to the browser's search box.
 */
export function listenForLinkShortcut(host: Element, surface: HTMLElement, controller: EditorController, view: { readDOMSelection(): void } | null = null): void {
  surface.addEventListener("keydown", (event) => {
    // Only from the text itself: a field inside a custom block keeps its own keys.
    if (event.target !== surface || event.defaultPrevented || event.isComposing || !matchesShortcut(event, linkHint.shortcut!)) return;
    // Only the editor's own popover: with none, the key stays the browser's.
    const popover = findLinkPopover(host, controller, false);
    if (!popover) return;
    event.preventDefault();
    // Words selected just before the key may not have reached the model yet.
    view?.readDOMSelection();
    if (canEditLink(controller)) popover.edit();
  });
}
