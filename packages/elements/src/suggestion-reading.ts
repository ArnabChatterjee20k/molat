// Reads what the suggestion UI needs from a Doc: the suggestions, who made them, what they change.
import { findSuggestions, isTextRun, textBlocks, type Actor, type BlockId, type Doc, type Mark, type Operation, type Point, type Selection, type Suggestion, type TextRange } from "@molat/engine";
import { blockText, findBlock } from "./doc-reading.ts";

/** The most characters of a change or a block shown in a card or the panel; longer text ends in an ellipsis. */
export const MAX_SHOWN_CHARACTERS = 200;

/** What a backend's suggestion details hold, as far as the cards read them. */
export interface SuggestionDetailsView {
  readonly reason?: string;
  readonly alternatives?: readonly string[];
  readonly skill?: string;
}

/** Finds the details of a suggestion by its id; null or undefined when it has none. `@molat/backend`'s `SuggestionDetailsStore.get` fits, bound to a document. */
export type SuggestionDetailsLookup = (suggestionId: string) => SuggestionDetailsView | null | undefined | Promise<SuggestionDetailsView | null | undefined>;

const suggestionsByDoc = new WeakMap<Doc, readonly Suggestion[]>();

/** Every suggestion in the doc, in document order. Remembered per document object, so every reader on one change shares one scan. */
export function suggestionsIn(doc: Doc): readonly Suggestion[] {
  let found = suggestionsByDoc.get(doc);
  if (!found) {
    found = findSuggestions(doc);
    suggestionsByDoc.set(doc, found);
  }
  return found;
}

/** The text cut to MAX_SHOWN_CHARACTERS, ending in an ellipsis when it was longer. */
export function shortened(text: string, limit = MAX_SHOWN_CHARACTERS): string {
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

/** A short name for an author: the id, with the model of an agent. Never empty. */
export function authorLabel(author: Actor | null): string {
  if (!author) return "Unknown author";
  const name = author.kind === "agent" && author.model ? `${author.id} (${author.model})` : author.id;
  return shortened(name.replace(/\s+/g, " ").trim(), 80) || "Unknown author";
}

/** Whether two authors are the same person or agent: kind and id decide, a model or run does not. */
export function isSameAuthor(a: Actor | null, b: Actor | null): boolean {
  return a === null || b === null ? a === b : a.kind === b.kind && a.id === b.id;
}

/** The text of each range, in order, joined. */
function textOfRanges(doc: Doc, ranges: readonly TextRange[]): string {
  return ranges.map((range) => blockText(findBlock(doc, range.blockId)).slice(range.from, range.to)).join(" ");
}

/** What a suggestion would add and remove, as text (an atom shows as a single placeholder character). */
export function changeOf(doc: Doc, suggestion: Suggestion): { readonly inserted: string; readonly deleted: string } {
  return { inserted: textOfRanges(doc, suggestion.insertions), deleted: textOfRanges(doc, suggestion.deletions) };
}

/** The point a selection's caret is at: its head, for a text selection. */
function caretOf(selection: Selection): Point | null {
  return selection.kind === "text" ? selection.head : null;
}

function covers(range: TextRange, point: Point): boolean {
  return range.blockId === point.blockId && range.from <= point.offset && point.offset < range.to;
}

function endsAt(range: TextRange, point: Point): boolean {
  return range.blockId === point.blockId && range.to === point.offset;
}

/**
 * The suggestion whose text the caret is in, else the first one it is right at the end of. Where one
 * suggestion ends and the next begins, the caret belongs to the one that starts there. Null for a range selection or no caret.
 */
export function suggestionAtCaret(doc: Doc, selection: Selection): Suggestion | null {
  const caret = caretOf(selection);
  if (!caret || selection.kind !== "text" || selection.anchor.blockId !== caret.blockId || selection.anchor.offset !== caret.offset) return null;
  const all = suggestionsIn(doc);
  const ranges = (suggestion: Suggestion) => [...suggestion.insertions, ...suggestion.deletions];
  return (
    all.find((suggestion) => ranges(suggestion).some((range) => covers(range, caret))) ??
    all.find((suggestion) => ranges(suggestion).some((range) => endsAt(range, caret))) ??
    null
  );
}

/** The first range of a suggestion in document order: its insertions and deletions share blocks, so the earlier of the two firsts. */
export function firstRange(suggestion: Suggestion, order: ReadonlyMap<BlockId, number>): TextRange {
  const candidates = [suggestion.insertions[0], suggestion.deletions[0]].filter((range): range is TextRange => range !== undefined);
  return candidates.sort((a, b) => (order.get(a.blockId) ?? 0) - (order.get(b.blockId) ?? 0) || a.from - b.from)[0]!;
}

/** Each text block's place in the document. */
export function blockOrder(doc: Doc): Map<BlockId, number> {
  const order = new Map<BlockId, number>();
  for (const block of textBlocks(doc)) order.set(block.id, order.size);
  return order;
}

/** Suggestions grouped by the text block they start in, in document order. */
export function groupedByBlock(doc: Doc, suggestions: readonly Suggestion[]): { readonly blockId: BlockId; readonly suggestions: readonly Suggestion[] }[] {
  const order = blockOrder(doc);
  const groups = new Map<BlockId, Suggestion[]>();
  for (const suggestion of suggestions) {
    const blockId = firstRange(suggestion, order).blockId;
    const group = groups.get(blockId);
    if (group) group.push(suggestion);
    else groups.set(blockId, [suggestion]);
  }
  return [...groups].map(([blockId, grouped]) => ({ blockId, suggestions: grouped }));
}

/** The caret selection at the start of a suggestion, for "show me this one". */
export function startOf(suggestion: Suggestion, doc: Doc): Selection {
  const range = firstRange(suggestion, blockOrder(doc));
  const point = { blockId: range.blockId, offset: range.from };
  return { kind: "text", anchor: point, head: point };
}

/** The selection over a suggestion's text in its first block (its first range), for placing a card. */
export function rangeSelectionOf(suggestion: Suggestion, doc: Doc): Selection {
  const range = firstRange(suggestion, blockOrder(doc));
  return { kind: "text", anchor: { blockId: range.blockId, offset: range.from }, head: { blockId: range.blockId, offset: range.to } };
}

/** The marks of the inserted run at the start of `range`, its insertion mark included: a replacement wording is written in the same marks, then accepted with the suggestion. */
function marksOfInsertion(doc: Doc, range: TextRange): readonly Mark[] {
  let offset = 0;
  for (const inline of findBlock(doc, range.blockId)?.content ?? []) {
    const length = isTextRun(inline) ? inline.text.length : 1;
    if (offset + length > range.from) return inline.marks ?? [];
    offset += length;
  }
  return [];
}

/**
 * Operations that swap the suggested new text for `wording`, to run before `acceptSuggestion` in the same
 * transaction. Null when the suggestion adds no text. The first inserted stretch becomes the wording; any
 * other stretch (the suggestion spans blocks) is removed.
 */
export function swapInsertionOperations(doc: Doc, suggestion: Suggestion, wording: string): Operation[] | null {
  const [first, ...rest] = suggestion.insertions;
  if (!first || wording === "") return null;
  const marks = marksOfInsertion(doc, first);
  const text = { text: wording, ...(marks.length > 0 ? { marks } : {}) };
  // Right to left, so earlier offsets stay valid.
  const operations: Operation[] = [];
  for (const range of [...rest].reverse()) operations.push({ type: "remove_inline", blockId: range.blockId, offset: range.from, length: range.to - range.from });
  operations.push({ type: "remove_inline", blockId: first.blockId, offset: first.from, length: first.to - first.from });
  operations.push({ type: "insert_inline", blockId: first.blockId, offset: first.from, inlines: [text] });
  return operations;
}
