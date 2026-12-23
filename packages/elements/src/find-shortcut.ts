// Mod+F, Mod+Alt+F, Mod+G and Shift+Mod+G in the text box work the editor's find bar.
import type { EditorController } from "@molat/engine";
import { matchesShortcut } from "@ui-sdk/core";
import { findBarOf } from "./editor-element.ts";
import { findShortcuts } from "./formatting.ts";

/** Hands the find keys pressed in `surface` to `host`'s find bar. With no find bar for this editor they stay the browser's. */
export function listenForFindShortcuts(host: Element, surface: HTMLElement, controller: EditorController): void {
  surface.addEventListener("keydown", (event) => {
    // Only from the text itself: a field inside a custom block keeps its own keys.
    if (event.target !== surface || event.defaultPrevented || event.isComposing) return;
    const pressed = (Object.keys(findShortcuts) as (keyof typeof findShortcuts)[]).find((name) => matchesShortcut(event, findShortcuts[name]));
    const bar = pressed && findBarOf(host, controller, false);
    if (!bar) return;
    event.preventDefault();
    if (pressed === "find") bar.open();
    else if (pressed === "replace") bar.open({ replace: true });
    else bar.openAtCaret(pressed);
  });
}
