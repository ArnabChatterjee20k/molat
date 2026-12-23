// Draws what a suggestion does to blocks, for the card and the panel.
import { defaultSchema, type EditorController } from "@molat/engine";
import { blockChangesOf, type PendingSuggestion } from "./suggestion-reading.ts";

/** Adds a line for each block the suggestion changes to `parent`, and how many more there are. Inline elements only, so it fits in a button. */
export function appendBlockChanges(parent: HTMLElement, controller: EditorController, suggestion: PendingSuggestion): void {
  const owner = parent.ownerDocument;
  const { lines, more, moreChanged } = blockChangesOf(controller.doc, suggestion, controller.schema ?? defaultSchema);
  for (const { kind, label, text, note } of lines) {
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
    if (note) {
      const said = owner.createElement("span");
      said.className = "molat-suggestion-note";
      said.textContent = note;
      line.append(" ", said);
    }
    parent.append(line);
  }
  if (more > 0) {
    const rest = owner.createElement("span");
    rest.className = "molat-suggestion-block-change";
    rest.textContent = `and ${more} more ${more === 1 ? "block" : "blocks"}${moreChanged > 0 ? `, ${moreChanged} changed since marked` : ""}`;
    parent.append(rest);
  }
}
