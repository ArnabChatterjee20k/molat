import { findSuggestions, type Operation } from "@molat/engine";

/** Whether an operation puts suggested text in the document. Looking through the whole document on each key would hold up typing in a long one. */
export function bringsSuggestion(op: Operation): boolean {
  if (op.type === "insert_block") return findSuggestions({ blocks: [op.block] }).length > 0;
  const content = op.type === "insert_inline" ? op.inlines : op.type === "add_mark" ? [{ text: "x", marks: [op.mark] }] : [];
  return findSuggestions({ blocks: [{ id: "changed", type: "paragraph", content }] }).length > 0;
}
