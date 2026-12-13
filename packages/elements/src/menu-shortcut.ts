// Alt+F10 in the text box moves focus into the floating menu beside the text: the bubble menu's
<<<<<<< HEAD
// toolbar, the link preview, or a suggestion's card. Escape there gives the text focus back.
=======
// toolbar, the link preview, or the menu of the table the caret is in. Escape there gives the text focus back.
>>>>>>> origin/main
import type { EditorController } from "@molat/engine";

type FloatingMenu = Element & { controller?: unknown; focusFloatingMenu?: () => boolean };

/** Moves focus into `host`'s bubble menu or link preview on Alt+F10 in `surface`, when one is showing. With none, the key is left alone. */
export function listenForMenuShortcut(host: Element, surface: HTMLElement, controller: EditorController): void {
  surface.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.key !== "F10") return;
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const root = host.getRootNode() as Document | ShadowRoot;
<<<<<<< HEAD
    const menus = root.querySelectorAll?.<FloatingMenu>("molat-bubble-menu, molat-link-popover, molat-suggestion-card") ?? [];
=======
    const menus = root.querySelectorAll?.<FloatingMenu>("molat-bubble-menu, molat-link-popover, molat-table-menu") ?? [];
>>>>>>> origin/main
    for (const menu of menus) {
      if (menu.controller !== controller || !menu.focusFloatingMenu?.()) continue;
      event.preventDefault();
      return;
    }
  });
}
