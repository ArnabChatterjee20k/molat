// Mod+F in the text box opens the find bar; Mod+G and F3 (with Shift: back) step through its matches from the text too.
import type { EditorController } from "@molat/engine";
import type { EditorView } from "@molat/view";
import { matchesShortcut } from "@ui-sdk/core";
import { findFindBar } from "./editor-element.ts";

/** Which way a key steps through the matches: 1 for the next, -1 for the one before, 0 for another key. */
export function stepOf(event: KeyboardEvent): 1 | -1 | 0 {
  if (matchesShortcut(event, "mod+g") || matchesShortcut(event, "f3")) return 1;
  if (matchesShortcut(event, "mod+shift+g") || matchesShortcut(event, "shift+f3")) return -1;
  return 0;
}

/** Opens `host`'s find bar on Mod+F anywhere in `surface`. With no bar for this editor, the keys stay the browser's. */
export function listenForFindShortcuts(host: Element, surface: HTMLElement, controller: EditorController, view: EditorView): void {
  surface.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    const step = stepOf(event);
    if (!step && !matchesShortcut(event, "mod+f")) return;
    const bar = findFindBar(host, controller);
    if (!bar || (step && !bar.isOpen)) return;
    event.preventDefault();
    if (step) return bar.step(step);
    // The caret may have moved without the editor having heard of it yet.
    view.readDOMSelection();
    bar.open();
  });
}
