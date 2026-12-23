// Mod+Alt+M in the text box starts a comment on the selection, or opens the thread the caret is in.
import type { EditorController } from "@molat/engine";
import { matchesShortcut } from "@ui-sdk/core";
import { findCommentPopover } from "./editor-element.ts";
import { commentHint } from "./formatting.ts";

/**
 * Starts a comment through `host`'s comment popover on Mod+Alt+M in `surface`. With no popover that has a
 * store for this editor the key is left to the browser; with one, it is taken even where nothing can be
 * commented on, so a stray press does nothing at all.
 */
export function listenForCommentShortcut(host: Element, surface: HTMLElement, controller: EditorController, view: { readDOMSelection(): void } | null = null): void {
  surface.addEventListener("keydown", (event) => {
    // Only from the text itself: a field inside a custom block keeps its own keys.
    if (event.target !== surface || event.defaultPrevented || event.isComposing || !matchesShortcut(event, commentHint.shortcut!)) return;
    const popover = findCommentPopover(host, controller, false);
    if (!popover?.isAvailable) return;
    event.preventDefault();
    // Words selected just before the key may not have reached the model yet.
    view?.readDOMSelection();
    popover.start();
  });
}
