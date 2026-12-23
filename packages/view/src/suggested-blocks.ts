// Marks a block's element with its pending block suggestion. Only attributes: the stylesheet draws the
// paragraph mark, bar and label from them, so nothing is added to the text the caret moves through.
import { isBlockSuggestion, type Attrs, type Block, type BlockSuggestion } from "@molat/engine";
import type { AuthorNames } from "./author-names.ts";
import { byAuthor, describeSuggestion } from "./review-marks.ts";
import { shownText } from "./shown-text.ts";

/** The suggestion id a block's element carries while the block has a pending block suggestion. */
export const BLOCK_SUGGESTION_ATTR = "data-block-suggestion";
/** What is suggested for the block: "insert", "split", "join", "remove", "move" or "set"; "moved" on the block that keeps a moved block's former place. */
export const SUGGESTED_CHANGE_ATTR = "data-suggested-change";
/** For "set": the label shown after the block, such as "was: Heading 1". */
export const SUGGESTED_FROM_ATTR = "data-suggested-from";

const MAX_TYPE_NAME_LENGTH = 40;

const typeNames: ReadonlyMap<string, string> = new Map([
  ["paragraph", "Text"],
  ["code_block", "Code block"],
  ["blockquote", "Quote"],
  ["callout", "Callout"],
  ["toggle", "Toggle"],
  ["column_layout", "Columns"],
  ["layout_column", "Column"],
  ["bullet_list", "Bulleted list"],
  ["ordered_list", "Numbered list"],
  ["task_list", "To-do list"],
  ["list_item", "List item"],
  ["task_item", "To-do"],
  ["horizontal_rule", "Divider"],
  ["image", "Image"],
  ["table", "Table"],
  ["math_block", "Equation"],
  ["table_of_contents", "Table of contents"],
]);

/** What a block type is called on screen: "Heading 1", "Quote", or a custom block's type as words. */
export function blockTypeName(type: string, attrs?: Attrs): string {
  if (type === "heading") {
    const level = attrs?.level;
    return typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 6 ? `Heading ${level}` : "Heading";
  }
  const known = typeNames.get(type);
  if (known) return known;
  const words = shownText(type, MAX_TYPE_NAME_LENGTH).replace(/[\p{Cc}\p{Cf}\s_-]+/gu, " ").trim();
  return words === "" ? "Block" : words[0]!.toUpperCase() + words.slice(1);
}

/** What a block was before a suggested "set", in words. The same type with other settings says so. */
export function previousTypeName(block: Block, previous: NonNullable<BlockSuggestion["previous"]>): string {
  const before = blockTypeName(previous.blockType, previous.attrs);
  if (previous.blockType === "task_item" && block.type === "task_item") return previous.attrs?.checked === true ? "checked" : "unchecked";
  return before === blockTypeName(block.type, block.attrs) ? "other settings" : before;
}

function describe(block: Block, suggestion: BlockSuggestion, names?: AuthorNames): string {
  const by = byAuthor(suggestion.author, names);
  switch (suggestion.kind) {
    case "insert":
      return `Suggested new block ${by}`;
    case "split":
      return `Suggested paragraph break before this ${by}`;
    case "join":
      return `Suggested joining to the paragraph before ${by}`;
    case "remove":
      return suggestion.moved === undefined ? `Suggested removal ${by}` : `A block was here before a suggested move ${by}`;
    case "move": {
      const was = suggestion.previous ? `, was ${previousTypeName(block, suggestion.previous)},` : "";
      return `Suggested move to here${was} ${by}`;
    }
    case "set":
      return `Suggested change, was ${previousTypeName(block, suggestion.previous!)}, ${by}`;
  }
}

/** Takes the marking of a block suggestion off a block's element. */
export function unmarkSuggestedBlock(dom: HTMLElement): void {
  for (const name of [BLOCK_SUGGESTION_ATTR, SUGGESTED_CHANGE_ATTR, SUGGESTED_FROM_ATTR, "aria-description"]) dom.removeAttribute(name);
}

/** Puts the block's suggestion on its element, or takes the marking off when it has none. */
export function markSuggestedBlock(dom: HTMLElement, block: Block, names?: AuthorNames): void {
  // A view can be handed blocks from anywhere; one that isn't a block suggestion shows as none.
  const suggestion = isBlockSuggestion(block.suggestion) ? block.suggestion : null;
  if (!suggestion) {
    if (dom.hasAttribute(BLOCK_SUGGESTION_ATTR)) unmarkSuggestedBlock(dom);
    return;
  }
  dom.setAttribute(BLOCK_SUGGESTION_ATTR, suggestion.suggestion);
  dom.setAttribute(SUGGESTED_CHANGE_ATTR, suggestion.moved === undefined ? suggestion.kind : "moved");
  describeSuggestion(dom, () => describe(block, suggestion, names));
  if (suggestion.previous) dom.setAttribute(SUGGESTED_FROM_ATTR, `was: ${previousTypeName(block, suggestion.previous)}`);
  else dom.removeAttribute(SUGGESTED_FROM_ATTR);
}
