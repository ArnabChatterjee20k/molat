// Mod+Alt+S turns suggestion mode on or off; Mod+Alt+Enter accepts and Mod+Alt+Backspace rejects the suggestion at the caret.
import type { EditorController } from "@molat/engine";
import type { RefusedEdit } from "@molat/view";
import { suggestionAtCaret } from "./suggestion-reading.ts";
import { canEdit, runEdit } from "./read-only.ts";

/** The suggestion shortcuts, for tooltips: the keys `listenForSuggestionShortcuts` takes. */
export const suggestionShortcuts = {
  toggle: "mod+alt+s",
  accept: "mod+alt+enter",
  reject: "mod+alt+backspace",
} as const;

function isApple(): boolean {
  return typeof navigator !== "undefined" && /mac|iphone|ipad|ipod/i.test(navigator.platform ?? "");
}

/** The command a keydown asks for: Mod and Alt, no Shift, and the physical key (Alt changes the character a letter gives). */
function wantedAction(event: KeyboardEvent): "toggle" | "accept" | "reject" | null {
  const hasMod = isApple() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!hasMod || !event.altKey || event.shiftKey) return null;
  if (event.code === "KeyS") return "toggle";
  if (event.code === "Enter" || event.code === "NumpadEnter") return "accept";
  if (event.code === "Backspace") return "reject";
  return null;
}

/** Runs the suggestion shortcuts in `surface`, telling `onRefused` when a suggestion can't be accepted or rejected. With the caret in no suggestion, accept and reject do nothing: the keys never reach the browser or the text. */
export function listenForSuggestionShortcuts(surface: HTMLElement, controller: EditorController, view: { readDOMSelection(): void } | null = null, onRefused?: (refused: RefusedEdit) => void): void {
  surface.addEventListener("keydown", (event) => {
    // Only from the text itself: a field inside a custom block keeps its own keys.
    if (event.target !== surface || event.isComposing) return;
    const action = wantedAction(event);
    if (!action) return;
    if (action === "toggle") {
      event.preventDefault();
      const next = !controller.isActive("suggesting");
      if (canEdit(controller, "setSuggesting", { on: next })) runEdit(controller, "setSuggesting", { on: next });
      return;
    }
    event.preventDefault();
    // The caret as the page shows it: a click just before the key may not have reached the model yet.
    // Synced first, so the command maps that caret, and the view doesn't put back the one before the click.
    view?.readDOMSelection();
    const suggestion = suggestionAtCaret(controller.doc, controller.selection);
    if (!suggestion) return;
    const command = action === "accept" ? "acceptSuggestion" : "rejectSuggestion";
    const result = runEdit(controller, command, { suggestion: suggestion.id });
    if (!result.ok) onRefused?.({ command, error: result.error });
  });
}
