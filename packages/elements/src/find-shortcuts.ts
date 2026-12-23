// The find keys in the text box: Mod+F opens the find bar, Mod+Alt+F opens it with its replace field, and Mod+G and F3
// (with Shift: back) step through the matches, opening it again with what it last looked for.
import type { EditorController } from "@molat/engine";
import type { EditorView } from "@molat/view";
import { matchesShortcut } from "@ui-sdk/core";
import { findFindBar } from "./editor-element.ts";
import { findShortcuts } from "./formatting.ts";

/** Which way a key steps through the matches: 1 for the next, -1 for the one before, 0 for another key. */
export function stepOf(event: KeyboardEvent): 1 | -1 | 0 {
  if (matchesShortcut(event, findShortcuts.next) || matchesShortcut(event, "f3")) return 1;
  if (matchesShortcut(event, findShortcuts.previous) || matchesShortcut(event, "shift+f3")) return -1;
  return 0;
}

/** Hands the find keys pressed anywhere in `surface` to `host`'s find bar. With no bar for this editor, they stay the browser's. */
export function listenForFindShortcuts(host: Element, surface: HTMLElement, controller: EditorController, view: EditorView): void {
  surface.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    const step = stepOf(event);
    const replace = matchesShortcut(event, findShortcuts.replace);
    if (!step && !replace && !matchesShortcut(event, findShortcuts.find)) return;
    const bar = findFindBar(host, controller);
    if (!bar) return;
    event.preventDefault();
    // The caret may have moved without the editor having heard of it yet.
    view.readDOMSelection();
    if (step) bar.step(step);
    else bar.open({ replace });
  });
}
