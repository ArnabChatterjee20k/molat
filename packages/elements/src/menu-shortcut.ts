// Alt+F10 in the text box moves focus into the floating menu beside the text: the bubble menu's
// toolbar, the link preview, a suggestion's card, a selected equation's field, or the menu of the table or block the caret is in. Escape there gives the text focus back.
import type { EditorController } from "@molat/engine";

type FloatingMenu = Element & { controller?: unknown; focusFloatingMenu?: () => boolean; readonly isWithinTable?: boolean };

/** Moves focus into `host`'s bubble menu or link preview on Alt+F10 in `surface`, when one is showing. With none, the key is left alone. */
export function listenForMenuShortcut(host: Element, surface: HTMLElement, controller: EditorController): void {
  surface.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.isComposing || event.key !== "F10") return;
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const root = host.getRootNode() as Document | ShadowRoot;
    const all = (selector: string): FloatingMenu[] => [...(root.querySelectorAll?.<FloatingMenu>(selector) ?? [])];
    const menus = all("molat-bubble-menu, molat-link-popover, molat-suggestion-card, molat-table-menu, molat-block-menu");
    // An image in a table cell before the table.
    const [inner, others] = [menus.filter((menu) => menu.isWithinTable), menus.filter((menu) => !menu.isWithinTable)];
    const table = others.findIndex((menu) => menu.localName === "molat-table-menu");
    // The bubble menu shows for a selected equation too, wherever the two are in the page: the equation's own field comes first.
    for (const menu of [...all("molat-math-popover"), ...others.toSpliced(table === -1 ? others.length : table, 0, ...inner)]) {
      if (menu.controller !== controller || !menu.focusFloatingMenu?.()) continue;
      event.preventDefault();
      return;
    }
  });
}
