// A button with a menu of agent actions (the tones, list or table), wired to the markup in index.html. Browser only.

/** Calls `run` with the value of the chosen item. After a pointer choice, and after closing one, `returnToText` gives focus back to the text; from the keyboard it returns to the button. */
export function mountActionMenu(menu: HTMLElement, run: (value: string) => void, returnToText: () => void): void {
  const button = menu.querySelector("button")!;
  // Held from the start: an open menu's content may be moved elsewhere in the page.
  const content = menu.querySelector("ui-menu-content")!;
  let isFromPointer = false;
  const noteInput = (event: Event): void => {
    isFromPointer = event.type === "pointerdown";
    // No animation from the keyboard.
    content.toggleAttribute("data-molat-instant", !isFromPointer);
  };
  for (const part of [button, content]) for (const type of ["pointerdown", "keydown"]) part.addEventListener(type, noteInput, { capture: true });
  const giveFocusBack = (): void => (isFromPointer ? returnToText() : button.focus());
  menu.addEventListener("openchange", (event) => {
    const { value, reason } = (event as CustomEvent<{ value: boolean; reason?: string }>).detail;
    if (!value && reason === "escape-key") giveFocusBack();
  });
  menu.addEventListener("action", (event) => {
    giveFocusBack();
    run(String((event as CustomEvent<{ value: unknown }>).detail.value));
  });
}
