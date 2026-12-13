// Whether the person last used the keyboard or a pointer. Popups opened from the
// keyboard skip their entrance animation (PLAN §6: never animate keyboard actions).
let lastInput: "keyboard" | "pointer" = "pointer";
let pointerIsDown = false;
const pointerUpListeners = new Set<() => void>();
let listening = false;

/**
 * Starts following keyboard and pointer input on the page, once. Elements call it when they join the
 * page, so the first key pressed (a Mod+K that opens a popup) is already counted.
 */
export function trackInput(): void {
  if (listening || typeof document === "undefined") return;
  listening = true;
  const options = { capture: true, passive: true };
  document.addEventListener("keydown", () => (lastInput = "keyboard"), options);
  document.addEventListener(
    "pointerdown",
    () => {
      lastInput = "pointer";
      pointerIsDown = true;
    },
    options,
  );
  const release = () => {
    if (!pointerIsDown) return;
    pointerIsDown = false;
    for (const listener of [...pointerUpListeners]) listener();
  };
  document.addEventListener("pointerup", release, options);
  document.addEventListener("pointercancel", release, options);
}

export function lastInputWasKeyboard(): boolean {
  trackInput();
  return lastInput === "keyboard";
}

/**
 * Marks a popup to open or close with no animation when the keyboard drove it
 * (styles.css reads `data-molat-instant`). Call it just before the popup changes.
 */
export function markInstant(popup: Element, isInstant: boolean = lastInputWasKeyboard()): void {
  popup.toggleAttribute("data-molat-instant", isInstant);
}

/** Whether a pointer is pressed right now, like while dragging out a selection. */
export function isPointerDown(): boolean {
  trackInput();
  return pointerIsDown;
}

/** Calls `listener` whenever a pressed pointer is released. Returns an unsubscribe function. */
export function onPointerRelease(listener: () => void): () => void {
  trackInput();
  pointerUpListeners.add(listener);
  return () => pointerUpListeners.delete(listener);
}
