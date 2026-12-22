// Draws what a suggestion does to blocks, for the card and the panel.
import type { Doc } from "@molat/engine";
import { blockChangesOf, type PendingSuggestion } from "./suggestion-reading.ts";

/** Adds a line for each block the suggestion changes to `parent`, and how many more there are. Inline elements only, so it fits in a button. */
export function appendBlockChanges(parent: HTMLElement, doc: Doc, suggestion: PendingSuggestion): void {
  const owner = parent.ownerDocument;
  const { lines, more } = blockChangesOf(doc, suggestion);
  for (const { kind, label, text } of lines) {
    const line = owner.createElement("span");
    line.className = "molat-suggestion-block-change";
    line.setAttribute("data-change", kind);
    line.append(label);
    if (text) {
      const content = owner.createElement(kind === "remove" ? "del" : "ins");
      content.className = kind === "remove" ? "molat-suggestion-deleted" : "molat-suggestion-inserted";
      content.textContent = text;
      line.append(" ", content);
    }
    parent.append(line);
  }
  if (more > 0) {
    const rest = owner.createElement("span");
    rest.className = "molat-suggestion-block-change";
    rest.textContent = `and ${more} more ${more === 1 ? "block" : "blocks"}`;
    parent.append(rest);
  }
}
