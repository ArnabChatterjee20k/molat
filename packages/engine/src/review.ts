// Comments and suggestions in the document: the marks that anchor comment threads and carry
// suggested insertions and deletions, and how to find them. Threads themselves live beside the doc.
import { textBlocks } from "./doc-index.ts";
import { contentLength, markSpans } from "./inline.ts";
import { findAttrsProblem, isPlainObject } from "./json.ts";
import type { Actor, Block, BlockId, BlockSuggestion, Doc, JsonValue, Mark } from "./model.ts";
import type { MarkSpec } from "./schema.ts";

/** Mark on commented text: `{ thread }`. */
export const COMMENT_MARK = "comment";
/** Mark on suggested new text: `{ suggestion, author }`. Rejecting removes the text. */
export const INSERTION_MARK = "insertion";
/** Mark on text suggested for removal: `{ suggestion, author }`. Accepting removes the text. */
export const DELETION_MARK = "deletion";

/** Longest thread or suggestion id. */
export const MAX_REVIEW_ID_LENGTH = 64;
/** Longest author id, model or run id. */
export const MAX_AUTHOR_FIELD_LENGTH = 256;

const reviewIdPattern = /^[A-Za-z0-9_-]+$/;
const actorKinds = new Set(["user", "agent", "system"]);
const authorFields = new Set(["kind", "id", "model", "runId"]);

/** Whether a value can be a thread or suggestion id: 1 to 64 of A–Z, a–z, 0–9, "_" and "-". */
export function isReviewId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_REVIEW_ID_LENGTH && reviewIdPattern.test(value);
}

function isAuthorField(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_AUTHOR_FIELD_LENGTH;
}

/** Whether a value is an `Actor` that can be a suggestion's author: known kind, short strings, no other fields. */
export function isAuthor(value: unknown): value is Actor {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) if (!authorFields.has(key)) return false;
  if (typeof value.kind !== "string" || !actorKinds.has(value.kind) || !isAuthorField(value.id)) return false;
  return (value.model === undefined || isAuthorField(value.model)) && (value.runId === undefined || isAuthorField(value.runId));
}

const suggestionMarkSpec: MarkSpec = {
  attrs: { suggestion: { validate: isReviewId }, author: { validate: (value: JsonValue) => isAuthor(value) } },
  inclusive: false,
  allowsOverlap: true,
};

/** The three review marks, for a schema. Several threads or suggestions can cover the same text. */
export const reviewMarkSpecs: Readonly<Record<string, MarkSpec>> = {
  [COMMENT_MARK]: { attrs: { thread: { validate: isReviewId } }, inclusive: false, allowsOverlap: true },
  [INSERTION_MARK]: suggestionMarkSpec,
  [DELETION_MARK]: suggestionMarkSpec,
};

/** Whether a mark type is a suggestion. Typed text never takes these marks from its neighbours. */
export function isSuggestionMark(type: string): boolean {
  return type === INSERTION_MARK || type === DELETION_MARK;
}

/** Whether a mark type is a review mark: a comment anchor or a suggestion. */
export function isReviewMark(type: string): boolean {
  return type === COMMENT_MARK || isSuggestionMark(type);
}

/**
 * The marks new text may take over from the text it is written into or replaces: all of them but
 * `insertion` and `deletion`. A suggestion holds only what its author wrote or struck, so text from
 * anyone else (typing, an agent's replace) never joins it; suggestion mode adds its own mark instead.
 * Comment anchors and formatting carry over by their usual rules.
 */
export function withoutSuggestionMarks(marks: readonly Mark[]): readonly Mark[] {
  return marks.some((mark) => isSuggestionMark(mark.type)) ? marks.filter((mark) => !isSuggestionMark(mark.type)) : marks;
}

/** Text [from, to) in one text block. */
export interface TextRange {
  readonly blockId: BlockId;
  readonly from: number;
  readonly to: number;
}

/** A suggestion found in a document: what it would add and remove, and who suggested it. */
export interface Suggestion {
  readonly id: string;
  /** The author on its first mark in document order; null when that mark has none a schema checked (a schema without the review marks). */
  readonly author: Actor | null;
  /** Suggested new text, in document order. */
  readonly insertions: readonly TextRange[];
  /** Text suggested for removal, in document order. */
  readonly deletions: readonly TextRange[];
}

/** A comment thread's place in a document. */
export interface AnchoredThread {
  readonly thread: string;
  /** Commented text, in document order. More than one when the text spans blocks or was split by an edit. */
  readonly ranges: readonly TextRange[];
}

/** One run of one exact review mark in a text block. */
export interface ReviewSpan extends TextRange {
  readonly mark: Mark;
}

/**
 * Every run of marks of `type` in the doc, grouped by the id in attr `idAttr`, in document order
 * of each id's first run. Marks without a valid id are skipped.
 */
export function reviewSpans(doc: Doc, type: string, idAttr: string): Map<string, ReviewSpan[]> {
  const found = new Map<string, ReviewSpan[]>();
  for (const block of textBlocks(doc)) {
    const content = block.content!;
    for (const span of markSpans(content, 0, contentLength(content), (mark) => mark.type === type)) {
      const id = span.mark.attrs?.[idAttr];
      if (!isReviewId(id)) continue;
      let spans = found.get(id);
      if (!spans) found.set(id, (spans = []));
      spans.push({ blockId: block.id, from: span.from, to: span.to, mark: span.mark });
    }
  }
  return found;
}

/** Ranges of the spans, with touching or overlapping ranges in one block joined. Spans are in document order. */
function joinedRanges(spans: readonly ReviewSpan[]): TextRange[] {
  const ranges: TextRange[] = [];
  let open: { blockId: BlockId; from: number; to: number } | null = null;
  // Spans of one block are sorted by `from`; blocks come in document order.
  for (const span of spans) {
    if (open && open.blockId === span.blockId && span.from <= open.to) open.to = Math.max(open.to, span.to);
    else {
      if (open) ranges.push(open);
      open = { blockId: span.blockId, from: span.from, to: span.to };
    }
  }
  if (open) ranges.push(open);
  return ranges;
}

function bySpanOrder(order: ReadonlyMap<BlockId, number>): (a: ReviewSpan, b: ReviewSpan) => number {
  return (a, b) => order.get(a.blockId)! - order.get(b.blockId)! || a.from - b.from;
}

/** Every suggestion in the doc, in document order of its first mark. */
export function findSuggestions(doc: Doc): Suggestion[] {
  const order = new Map<BlockId, number>();
  for (const block of textBlocks(doc)) order.set(block.id, order.size);
  const insertions = reviewSpans(doc, INSERTION_MARK, "suggestion");
  const deletions = reviewSpans(doc, DELETION_MARK, "suggestion");
  const ids = [...new Set([...insertions.keys(), ...deletions.keys()])];
  const sort = bySpanOrder(order);
  const first = (id: string): ReviewSpan => [...(insertions.get(id) ?? []), ...(deletions.get(id) ?? [])].sort(sort)[0]!;
  const suggestions: { suggestion: Suggestion; first: ReviewSpan }[] = [];
  for (const id of ids) {
    const start = first(id);
    const author = start.mark.attrs?.author;
    suggestions.push({
      first: start,
      suggestion: {
        id,
        author: isAuthor(author) ? author : null,
        insertions: joinedRanges(insertions.get(id) ?? []),
        deletions: joinedRanges(deletions.get(id) ?? []),
      },
    });
  }
  return suggestions.sort((a, b) => sort(a.first, b.first)).map((entry) => entry.suggestion);
}

/** Every comment thread anchored in the doc, in document order of its first range. */
export function findCommentThreads(doc: Doc): AnchoredThread[] {
  return [...reviewSpans(doc, COMMENT_MARK, "thread")].map(([thread, spans]) => ({ thread, ranges: joinedRanges(spans) }));
}

// Suggestions on block structure: `Block.suggestion` (see model.ts).

/** Longest block type a "set" suggestion can name as the type before. */
export const MAX_BLOCK_TYPE_LENGTH = 256;

const blockSuggestionKinds = new Set(["insert", "split", "join", "remove", "move", "set"]);
/** The fields `isBlockSuggestion` checks one by one. Any other is kept unread, like a `contentHash` that is no hash. */
const checkedSuggestionFields = new Set(["kind", "suggestion", "author", "from", "moved", "previous", "holdsKept"]);
const previousFields = new Set(["blockType", "attrs"]);

function isPreviousBlock(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) if (!previousFields.has(key)) return false;
  if (typeof value.blockType !== "string" || value.blockType.length === 0 || value.blockType.length > MAX_BLOCK_TYPE_LENGTH) return false;
  return value.attrs === undefined || (isPlainObject(value.attrs) && findAttrsProblem(value.attrs) === null);
}

function isBlockIdField(value: unknown): boolean {
  return typeof value === "string" && value.length > 0 && !value.startsWith("$");
}

/**
 * Whether a value is a block suggestion: a known kind, a valid suggestion id and author, `from`
 * (a block id) exactly for "split" and "move", `moved` (a block id) at most for "remove", `holdsKept` (true) at most for "insert", `previous`
 * for "set" and at most for "move". Other fields, such as a newer client's, may hold any JSON within the limits of one attr value.
 */
export function isBlockSuggestion(value: unknown): value is BlockSuggestion {
  if (!isPlainObject(value)) return false;
  // Sync can't pass on a "__proto__" key.
  if (Object.hasOwn(value, "__proto__")) return false;
  if (Object.keys(value).some((key) => !checkedSuggestionFields.has(key)) && findAttrsProblem({ suggestion: value }) !== null) return false;
  if (typeof value.kind !== "string" || !blockSuggestionKinds.has(value.kind) || !isReviewId(value.suggestion) || !isAuthor(value.author)) return false;
  if (value.holdsKept !== undefined && (value.kind !== "insert" || value.holdsKept !== true)) return false;
  const hasFrom = value.from !== undefined;
  const hasPrevious = value.previous !== undefined;
  if (hasFrom !== (value.kind === "split" || value.kind === "move")) return false;
  if (value.kind === "set" ? !hasPrevious : hasPrevious && value.kind !== "move") return false;
  if (hasFrom && !isBlockIdField(value.from)) return false;
  if (value.moved !== undefined && (value.kind !== "remove" || !isBlockIdField(value.moved))) return false;
  return !hasPrevious || isPreviousBlock(value.previous);
}

/**
 * Whether a value is a block suggestion of a kind this version doesn't know, from a newer client: an
 * object with a `kind` it has no name for, within the limits of one attr value. It is kept with the
 * block as it is, and nothing here reads it: the block counts as having no suggestion.
 */
export function isUnknownBlockSuggestion(value: unknown): boolean {
  if (!isPlainObject(value) || typeof value.kind !== "string" || value.kind.length === 0 || value.kind.length > MAX_BLOCK_TYPE_LENGTH) return false;
  return !blockSuggestionKinds.has(value.kind) && findAttrsProblem({ suggestion: value }) === null;
}

/** A block's pending suggestion, or undefined when it has none of a kind this version knows. */
export function pendingSuggestion(block: Pick<Block, "suggestion">): BlockSuggestion | undefined {
  const suggestion = block.suggestion;
  return suggestion !== undefined && blockSuggestionKinds.has(suggestion.kind) ? suggestion : undefined;
}

/** A block suggestion found in a document, with the block it is on. */
export interface SuggestedBlock extends BlockSuggestion {
  readonly blockId: BlockId;
}

/** Every block with a pending suggestion of a kind this version knows, in document order (a container before what it holds). */
export function findBlockSuggestions(doc: Doc): SuggestedBlock[] {
  const found: SuggestedBlock[] = [];
  const stack: Block[] = [];
  for (let i = doc.blocks.length - 1; i >= 0; i--) stack.push(doc.blocks[i]!);
  while (stack.length > 0) {
    const block = stack.pop()!;
    const suggestion = pendingSuggestion(block);
    if (suggestion && isReviewId(suggestion.suggestion)) found.push({ ...suggestion, blockId: block.id });
    const children = block.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return found;
}
