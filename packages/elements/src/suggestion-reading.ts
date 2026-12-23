// Reads what the suggestion UI needs from a Doc: the suggestions, who made them, what they change.
import {
  DELETION_MARK,
  findBlock,
  findBlockSuggestions,
  findPlace,
  findSuggestions,
  hasChangedSinceMarked,
  INSERTION_MARK,
  isTextRun,
  isUnknownBlockSuggestion,
  wasEmptyWhenMarked,
  type Actor,
  type Block,
  type BlockId,
  type Doc,
  type Mark,
  type Operation,
  type Point,
  type Schema,
  type Selection,
  type SuggestedBlock,
  type Suggestion,
  type TextRange,
} from "@molat/engine";
import { suggestionDetailsLimits } from "@molat/backend";
import { authorName, blockTypeName, previousTypeName, textPreview, type AuthorNames } from "@molat/view";
import { blockText } from "./doc-reading.ts";

/** The most characters of a change or a block shown in a card or the panel; longer text ends in an ellipsis. */
export const MAX_SHOWN_CHARACTERS = 200;

/** What a backend's suggestion details hold, as far as the cards read them. */
export interface SuggestionDetailsView {
  readonly kind?: string;
  readonly reason?: string;
  readonly alternatives?: readonly string[];
  readonly skill?: string;
}

/** Finds the details of a suggestion by its id; null or undefined when it has none. `@molat/backend`'s `SuggestionDetailsStore.get` fits, bound to a document. */
export type SuggestionDetailsLookup = (suggestionId: string) => SuggestionDetailsView | null | undefined | Promise<SuggestionDetailsView | null | undefined>;

/** Everything one suggestion id covers: its inserted and struck text, and the blocks it would add, remove or change. */
export interface PendingSuggestion extends Suggestion {
  /**
   * The blocks with a block suggestion of this id, in document order. A moved block stands for its
   * move, so the empty block that keeps its former place is listed only when it is all there is. New
   * blocks inside a new one of this id are left out.
   */
  readonly blocks: readonly SuggestedBlock[];
  /** Where it starts: its first text, or its first block (`text` is null) when that comes earlier. */
  readonly start: { readonly blockId: BlockId; readonly text: TextRange | null };
}

const NONE: readonly PendingSuggestion[] = [];
const suggestionsByDoc = new WeakMap<Doc, readonly PendingSuggestion[]>();
/** The blocks with a suggestion in a top-level block, itself included, in document order. */
const markedInside = new WeakMap<Block, readonly Block[]>();
/** Suggested new blocks inside one that the same suggestion adds: it stands for them. */
const newInsideNew = new WeakSet<Block>();
/** What was last read from a run of marked blocks, by the first of them. */
const readings = new WeakMap<Block, { readonly marked: readonly Block[]; readonly suggestions: readonly PendingSuggestion[] }>();

function hasSuggestion(block: Block): boolean {
  if (block.suggestion) return true;
  return block.content?.some((inline) => inline.marks?.some((mark) => mark.type === INSERTION_MARK || mark.type === DELETION_MARK)) ?? false;
}

function markedBlocks(top: Block): readonly Block[] {
  let marked = markedInside.get(top);
  if (!marked) {
    const found: Block[] = [];
    // Each with the suggestion of the nearest new block around it.
    const pending: [Block, string | undefined][] = [[top, undefined]];
    while (pending.length > 0) {
      const [block, around] = pending.pop()!;
      if (hasSuggestion(block)) found.push(block);
      const own = block.suggestion?.kind === "insert" ? block.suggestion.suggestion : undefined;
      if (own !== undefined && own === around) newInsideNew.add(block);
      const children = block.children ?? [];
      for (let i = children.length - 1; i >= 0; i--) pending.push([children[i]!, own ?? around]);
    }
    marked = found;
    markedInside.set(top, marked);
  }
  return marked;
}

/**
 * Every suggestion in the doc, text and block parts of one id together, in document order. An edit
 * reads only the top-level block it changed; when no block with a suggestion changed, the same array
 * comes back, so a reader can tell there is nothing new to show.
 */
export function suggestionsIn(doc: Doc): readonly PendingSuggestion[] {
  let found = suggestionsByDoc.get(doc);
  if (!found) {
    const marked: Block[] = [];
    for (const top of doc.blocks) for (const block of markedBlocks(top)) marked.push(block);
    found = readSuggestions(marked);
    suggestionsByDoc.set(doc, found);
  }
  return found;
}

function readSuggestions(marked: readonly Block[]): readonly PendingSuggestion[] {
  const first = marked[0];
  if (!first) return NONE;
  const last = readings.get(first);
  if (last && last.marked.length === marked.length && last.marked.every((block, index) => block === marked[index])) return last.suggestions;
  // Only the marked blocks, side by side: each is read for its own suggestions, so what it holds is left out.
  const doc: Doc = { blocks: marked.map(({ children: _, ...block }) => block) };
  const order = new Map<BlockId, number>(marked.map((block, index) => [block.id, index]));
  const blocksById = new Map<string, SuggestedBlock[]>();
  for (const change of findBlockSuggestions(doc)) {
    if (newInsideNew.has(marked[order.get(change.blockId)!]!)) continue;
    const known = blocksById.get(change.suggestion);
    if (known) known.push(change);
    else blocksById.set(change.suggestion, [change]);
  }
  for (const [id, blocks] of blocksById) {
    const shown = blocks.filter((block) => block.moved === undefined);
    if (shown.length > 0) blocksById.set(id, shown);
  }
  const placeOf = (blockId: BlockId) => order.get(blockId) ?? 0;
  const suggestions: PendingSuggestion[] = [];
  for (const suggestion of findSuggestions(doc)) {
    const blocks = blocksById.get(suggestion.id) ?? [];
    blocksById.delete(suggestion.id);
    const text = [suggestion.insertions[0], suggestion.deletions[0]]
      .filter((range): range is TextRange => range !== undefined)
      .sort((a, b) => placeOf(a.blockId) - placeOf(b.blockId) || a.from - b.from)[0]!;
    const isBlockFirst = blocks.length > 0 && placeOf(blocks[0]!.blockId) < placeOf(text.blockId);
    suggestions.push({ ...suggestion, author: isBlockFirst ? blocks[0]!.author : suggestion.author, blocks, start: isBlockFirst ? { blockId: blocks[0]!.blockId, text: null } : { blockId: text.blockId, text } });
  }
  for (const [id, blocks] of blocksById) suggestions.push({ id, author: blocks[0]!.author, insertions: [], deletions: [], blocks, start: { blockId: blocks[0]!.blockId, text: null } });
  suggestions.sort((a, b) => placeOf(a.start.blockId) - placeOf(b.start.blockId) || (a.start.text?.from ?? 0) - (b.start.text?.from ?? 0));
  readings.set(first, { marked, suggestions });
  return suggestions;
}

/** The text cut to MAX_SHOWN_CHARACTERS, ending in an ellipsis when it was longer. */
export function shortened(text: string, limit = MAX_SHOWN_CHARACTERS): string {
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

/** The label for a suggestion's kind, or null when it has none to show. A backend's word for it is not trusted: it may be any value, or longer than a label. */
export function kindLabel(kind: unknown): string | null {
  return typeof kind === "string" ? shortened(kind.slice(0, 1000).replace(/\s+/g, " ").trim(), suggestionDetailsLimits.maxKindChars) || null : null;
}

/** A short name for an author: what `names` calls them, else the id, with the model of an agent. Never empty. */
export function authorLabel(author: Actor | null, names?: AuthorNames | null): string {
  return authorName(author, names) ?? "Unknown author";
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

/** One line about a block a suggestion changes: what happens to it, and the start of its text when that says which block. */
export interface BlockChangeLine {
  readonly kind: SuggestedBlock["kind"];
  readonly label: string;
  readonly text: string;
  /** What to know before accepting: the block isn't what it was when it was suggested for removal. */
  readonly note?: string;
}

/** The most lines about blocks a card or a row shows; the rest are counted. */
const MAX_BLOCK_LINES = 3;

/** Whether accepting its removal leaves a block in place: an empty line written in since, unless a block around it is suggested for removal too. */
function isKeptWhenAccepted(doc: Doc, block: Block): boolean {
  if (!wasEmptyWhenMarked(block)) return false;
  for (let id = findPlace(doc, block.id)?.parentId ?? null; id !== null; id = findPlace(doc, id)?.parentId ?? null) if (findBlock(doc, id)?.suggestion?.kind === "remove") return false;
  return true;
}

/** What a suggestion does to blocks, in words: the first few, how many more there are, and how many of those accepting removes though they changed since they were marked. */
export function blockChangesOf(doc: Doc, suggestion: PendingSuggestion, schema: Schema): { readonly lines: readonly BlockChangeLine[]; readonly more: number; readonly moreChanged: number } {
  const lines = suggestion.blocks.slice(0, MAX_BLOCK_LINES).map((change): BlockChangeLine => {
    const block = findBlock(doc, change.blockId);
    const name = block ? blockTypeName(block.type, block.attrs) : "Block";
    switch (change.kind) {
      case "insert":
        // Its text is already shown when the same suggestion wrote it.
        return { kind: change.kind, label: `New block: ${name}`, text: block && suggestion.insertions.length === 0 ? textPreview(block, 80) : "" };
      case "remove":
        // The moved block is gone: only its former place is left.
        if (change.moved !== undefined) return { kind: change.kind, label: "Moved block no longer here", text: "" };
        if (block && wasEmptyWhenMarked(block)) return { kind: change.kind, label: "Remove empty line", text: "", ...(hasChangedSinceMarked(block, schema) ? { note: isKeptWhenAccepted(doc, block) ? "Has content now, so accepting keeps it" : "Changed since it was marked" } : {}) };
        return { kind: change.kind, label: `Remove block: ${name}`, text: block ? textPreview(block, 80) : "", ...(block && hasChangedSinceMarked(block, schema) ? { note: "Changed since it was marked" } : {}) };
      case "move": {
        const was = block && change.previous ? `, was ${previousTypeName(block, change.previous)}` : "";
        return { kind: change.kind, label: `Move block: ${name}${was}`, text: block ? textPreview(block, 80) : "" };
      }
      case "split":
        return { kind: change.kind, label: "New paragraph break", text: "" };
      case "join":
        return { kind: change.kind, label: "Remove paragraph break", text: "" };
      case "set": {
        const before = block && change.previous ? previousTypeName(block, change.previous) : "";
        return { kind: change.kind, label: before === "other settings" ? `Change settings: ${name}` : `Change ${before} to ${before === "checked" ? "unchecked" : before === "unchecked" ? "checked" : name}`, text: "" };
      }
    }
  });
  const rest = suggestion.blocks.slice(MAX_BLOCK_LINES);
  const moreChanged = rest.filter((change) => {
    const block = change.kind === "remove" ? findBlock(doc, change.blockId) : undefined;
    return block !== undefined && hasChangedSinceMarked(block, schema) && !isKeptWhenAccepted(doc, block);
  }).length;
  return { lines, more: rest.length, moreChanged };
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

/** The suggestion of the innermost block suggestion `blockId` is in. A suggested break counts only at the start of its block, where its mark is. */
function suggestionAround(doc: Doc, blockId: BlockId, isAtStart: boolean): PendingSuggestion | null {
  for (let id: BlockId | null = blockId; id !== null; id = findPlace(doc, id)?.parentId ?? null) {
    const change = findBlock(doc, id)?.suggestion;
    // A kind this version can't read may share its id with one it can, which is not what the caret is in.
    if (!change || isUnknownBlockSuggestion(change)) continue;
    if ((change.kind === "split" || change.kind === "join") && !(isAtStart && id === blockId)) continue;
    const found = suggestionsIn(doc).find((suggestion) => suggestion.id === change.suggestion);
    if (found) return found;
  }
  return null;
}

/**
 * The suggestion whose text the caret is in, else the first one it is right at the end of, else the
 * one suggesting a change to the block it is in. Where one suggestion ends and the next begins, the
 * caret belongs to the one that starts there. A single selected block counts as a caret in it. Null
 * for a range selection or no caret.
 */
export function suggestionAtCaret(doc: Doc, selection: Selection): PendingSuggestion | null {
  const all = suggestionsIn(doc);
  if (all.length === 0) return null;
  if (selection.kind === "blocks") return selection.blockIds.length === 1 ? suggestionAround(doc, selection.blockIds[0]!, true) : null;
  const caret = caretOf(selection);
  if (!caret || selection.anchor.blockId !== caret.blockId || selection.anchor.offset !== caret.offset) return null;
  const ranges = (suggestion: Suggestion) => [...suggestion.insertions, ...suggestion.deletions];
  return (
    all.find((suggestion) => ranges(suggestion).some((range) => covers(range, caret))) ??
    all.find((suggestion) => ranges(suggestion).some((range) => endsAt(range, caret))) ??
    suggestionAround(doc, caret.blockId, caret.offset === 0)
  );
}

/** Suggestions grouped by the block they start in, in document order. */
export function groupedByBlock(suggestions: readonly PendingSuggestion[]): { readonly blockId: BlockId; readonly suggestions: readonly PendingSuggestion[] }[] {
  const groups = new Map<BlockId, PendingSuggestion[]>();
  for (const suggestion of suggestions) {
    const { blockId } = suggestion.start;
    const group = groups.get(blockId);
    if (group) group.push(suggestion);
    else groups.set(blockId, [suggestion]);
  }
  return [...groups].map(([blockId, grouped]) => ({ blockId, suggestions: grouped }));
}

function caretAt(blockId: BlockId, offset: number): Selection {
  return { kind: "text", anchor: { blockId, offset }, head: { blockId, offset } };
}

/** The selection for "show me this one": the caret at its start, or the whole block when it starts at one that holds no text itself. */
export function startOf(suggestion: PendingSuggestion, doc: Doc): Selection {
  const { blockId, text } = suggestion.start;
  if (text) return caretAt(blockId, text.from);
  return findBlock(doc, blockId)?.content ? caretAt(blockId, 0) : { kind: "blocks", blockIds: [blockId] };
}

/** What to place a card beside: the suggestion's first text, the mark of a suggested break, or the block it starts at. */
export function placeOf(suggestion: PendingSuggestion): Selection | BlockId {
  const { blockId, text } = suggestion.start;
  if (text) return { kind: "text", anchor: { blockId, offset: text.from }, head: { blockId, offset: text.to } };
  const kind = suggestion.blocks[0]?.kind;
  return kind === "split" || kind === "join" ? caretAt(blockId, 0) : blockId;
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
