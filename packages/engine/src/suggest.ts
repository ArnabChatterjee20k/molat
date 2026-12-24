// Suggestion mode: an editor's own direct edits become suggestions (see review.ts for the marks).
//
//   insert_inline  -> the same insert, with an `insertion` mark by the editor's actor
//   remove_inline  -> `deletion` mark on the text; text inside the actor's own pending insertion is removed for real
//   replacing text -> both marks under one suggestion id (a removal, then an insert at the end of what it covered)
//   split_block    -> the split, and a "split" block suggestion on the new block (inside a pending
//                     inserted block, anyone's, the new block is part of that insertion instead)
//   merge_block    -> a "join" block suggestion on the block that would join (nothing moves)
//   set_block      -> the change, and a "set" block suggestion holding the type and attrs before
//                     (one that sets or clears `suggestion` itself is refused)
//   insert_block   -> the block, with an "insert" block suggestion (a table as a whole; rows, cells and
//                     columns of a table that is there already are refused)
//   remove_block   -> a "remove" block suggestion on the block (nothing goes); an own suggested split is
//                     joined back with its text struck, and rows, cells and columns are refused
//   move_block     -> the move, a "move" block suggestion on the block, and an empty block suggested for
//                     removal (`moved`) in its former place, where rejecting puts it back. Moved back there
//                     by the end of a transaction, it has no suggestion any more
//                     (a list item too, so indenting and outdenting are suggested moves)
//   add_mark, remove_mark -> formatting stays a direct edit (bold is applied, not suggested, until
//                     format suggestions come with #352); of the review marks themselves it is
//                     refused, since only suggestion mode and the review commands write those
// Everything in the actor's own pending inserted block is new, so edits inside it stay direct; so is
// undoing an own pending split by joining it back. What was there before, or is put there directly (see
// direct-edit.ts), is not: the inserted block then says that it `holdsKept`, and rejecting keeps it. Nor is text someone else suggested in it: the actor's removal strikes that text, and
// can't take the block with it. A block suggested for removal counts as gone: joins
// pass over it, deleting or changing more in it does nothing, and nothing new goes into it. All block suggestions of one transaction share one id.
//
// Which typed text joins one suggestion ("consecutive typing"): text inserted at the point where the
// previous edit of this actor ended, when nothing else changed the document since (any other
// transaction that changes it, a peer's included, ends the run), and text typed between two pieces
// of one of the actor's own pending insertions. Anything else starts a new suggestion.
import { step } from "./command-draft.ts";
import { createBlockId } from "./block-id.ts";
import { blockOf, isWithin, peekBlock, peekSiblings, placeOf, shellOf } from "./doc-index.ts";
import type { DocView } from "./doc-index.ts";
import { inlinesAcross, lengthOf } from "./edit-content.ts";
import { isFormerPlace } from "./former-place.ts";
import { contentLength, contentText, inlineAt, inlineLength, sliceContent, withMarks } from "./inline.ts";
import { attrsEqual, isPlainObject } from "./json.ts";
import { isTextRun } from "./model.ts";
import type { Actor, Attrs, Block, BlockId, BlockSuggestion, Inline, Mark } from "./model.ts";
import type { BlockPlace, Operation, Result } from "./operation.ts";
import type { TextRange } from "./kept-since.ts";
import { EMPTY_LINE_HASH, matchesRemovalHash, removalHash } from "./removal-changes.ts";
import { fail, ok } from "./result.ts";
import {
  DELETION_MARK,
  findBlockSuggestions,
  INSERTION_MARK,
  pendingSuggestion,
  withoutSuggestionMarks,
} from "./review.ts";
import { SplitOrigins } from "./split-origins.ts";
import { isTableStructureType } from "./table.ts";
import { addOperation } from "./state.ts";
import type { Draft, SuggestionMode, SuggestionRun } from "./state.ts";

/**
 * Commands that stay direct in suggestion mode: undo and redo (never rewritten), and the ones that
 * resolve suggestions and comments instead of making text edits.
 */
export const directCommands: ReadonlySet<string> = new Set(["undo", "redo", "acceptSuggestion", "rejectSuggestion", "acceptSuggestions", "rejectSuggestions", "addComment", "removeComment"]);

/** A suggestion mode for one transaction by `actor`, carrying on from the typing run of the previous one. */
export function createSuggestionMode(actor: Actor, run: SuggestionRun | null): SuggestionMode {
  return { actor, run, removedCount: 0, settle, rewrite: rewriteOperation };
}

/** Whether an inline (as given, unchecked) is inserted text of one of `ids`, with no review mark of any other suggestion. */
function isInsertedBy(inline: unknown, ids: ReadonlySet<string>): boolean {
  if (!isPlainObject(inline) || !Array.isArray(inline.marks)) return false;
  const reviewIds = inline.marks.map((mark: unknown) => (isPlainObject(mark) && (mark.type === INSERTION_MARK || mark.type === DELETION_MARK) ? (isPlainObject(mark.attrs) ? mark.attrs.suggestion : undefined) : null));
  const isInserted = inline.marks.some((mark: unknown) => isPlainObject(mark) && mark.type === INSERTION_MARK);
  return isInserted && reviewIds.every((id: unknown) => id === null || (typeof id === "string" && ids.has(id)));
}

/**
 * While suggesting, the ops run before accepting or rejecting suggestions (`ids`) stay direct, like
 * the command, so they may only swap the suggested new text it resolves: remove text inserted by one
 * of `ids`, or insert text marked as inserted by one of them (such as another wording, picked in the
 * suggestion card). Anything else would be a direct edit made in suggestion mode.
 */
export function checkReviewedTextEdit(d: Draft, op: Operation, ids: ReadonlySet<string>): Result {
  const value: unknown = op;
  const refused = fail(
    "suggestion_unsupported",
    "In suggestion mode, the ops run before accepting or rejecting a suggestion may only change the suggested new text it resolves.",
    "Apply other edits on their own, so they become suggestions, or turn suggestion mode off.",
    { op: isPlainObject(value) && typeof value.type === "string" ? value.type.slice(0, 64) : null },
  );
  if (!isPlainObject(value)) return refused;
  if (value.type === "insert_inline") return Array.isArray(value.inlines) && value.inlines.length > 0 && value.inlines.every((inline: unknown) => isInsertedBy(inline, ids)) ? ok() : refused;
  if (value.type !== "remove_inline") return refused;
  const content = typeof value.blockId === "string" ? blockOf(d.run.view, value.blockId)?.content : undefined;
  const { offset, length } = value;
  if (!content || typeof offset !== "number" || typeof length !== "number" || !Number.isInteger(offset) || !Number.isInteger(length) || length <= 0) return refused;
  let pos = 0;
  for (const inline of content) {
    const start = pos;
    pos += inlineLength(inline);
    if (pos <= offset) continue;
    if (start >= offset + length) break;
    if (!isInsertedBy(inline, ids)) return refused;
  }
  // A range past the end is reported by the apply.
  return ok();
}

/** The error for an edit that suggestion mode can't turn into a suggestion yet. */
export function suggestionUnsupported(what: string) {
  return fail("suggestion_unsupported", `Suggestion mode can't suggest ${what} yet.`, "Turn suggestion mode off to edit the structure of the document (run setSuggesting with { on: false }), or edit text only.", { edit: what });
}

/** Whether two actors are the same editor identity (kind and id; a model or run does not make another author). */
export function isSameActor(a: Actor, b: Actor): boolean {
  return a.kind === b.kind && a.id === b.id;
}

function authorOf(actor: Actor): Attrs {
  return { kind: actor.kind, id: actor.id, ...(actor.model !== undefined ? { model: actor.model } : {}), ...(actor.runId !== undefined ? { runId: actor.runId } : {}) };
}

function isOwnInsertion(mark: Mark, actor: Actor): boolean {
  const author = mark.attrs?.author;
  return mark.type === INSERTION_MARK && isPlainObject(author) && author.kind === actor.kind && author.id === actor.id;
}

function isOthersInsertion(mark: Mark, actor: Actor): boolean {
  return mark.type === INSERTION_MARK && !isOwnInsertion(mark, actor);
}

/** Whether someone else suggested any of a block's text. */
export function holdsOthersInsertion(block: Block, actor: Actor): boolean {
  return block.content?.some((inline) => inline.marks?.some((mark) => isOthersInsertion(mark, actor))) ?? false;
}

function ownInsertionIds(inline: Inline | undefined, actor: Actor): string[] {
  const ids: string[] = [];
  for (const mark of inline?.marks ?? []) {
    const id = mark.attrs?.suggestion;
    if (isOwnInsertion(mark, actor) && typeof id === "string") ids.push(id);
  }
  return ids;
}

export function isStruck(inline: Inline): boolean {
  return (inline.marks ?? []).some((mark) => mark.type === DELETION_MARK);
}

function newSuggestionId(): string {
  return "s" + createBlockId();
}

/**
 * Starts one deletion of a range across blocks: every removal until `endRangeDeletion` is marked
 * under one id, the one this transaction's block suggestions share, so the range, its join and the
 * text typed in its place are one suggestion. Returns that id.
 */
export function startRangeDeletion(mode: SuggestionMode): string {
  mode.blockSuggestion ??= newSuggestionId();
  mode.rangeDeletion = mode.blockSuggestion;
  return mode.rangeDeletion;
}

/** Ends the range deletion `startRangeDeletion` began: later removals get ids of their own again. */
export function endRangeDeletion(mode: SuggestionMode): void {
  delete mode.rangeDeletion;
}

/** Applies an op as it is. */
function plain(d: Draft, op: Operation): Result {
  const result = addOperation(d, op);
  return result.ok ? ok() : result;
}

function rewriteOperation(d: Draft, op: Operation): Result {
  const mode = d.suggest!;
  switch (op.type) {
    case "insert_inline":
    case "remove_inline": {
      const marks = d.state.schema.marks;
      if (!marks.has(INSERTION_MARK) || !marks.has(DELETION_MARK)) {
        return fail("suggestion_unsupported", "This schema has no insertion and deletion marks, so suggestion mode has nothing to suggest with.", "Use a schema that includes the review marks (the default schema does).");
      }
      return op.type === "insert_inline" ? suggestInsertion(d, mode, op) : suggestRemoval(d, mode, op);
    }
    case "add_mark":
    case "remove_mark": {
      // A raw review mark would add or drop a suggestion, or claim another author, without accept or reject.
      const markType: unknown = op.type === "add_mark" ? (isPlainObject(op.mark) ? op.mark.type : undefined) : op.markType;
      if (markType === INSERTION_MARK || markType === DELETION_MARK) {
        return fail("suggestion_unsupported", `An edit can't ${op.type === "add_mark" ? "add" : "remove"} a ${markType} mark in suggestion mode.`, "Accept or reject suggestions with acceptSuggestion or rejectSuggestion; typing and deleting make the marks.", { markType });
      }
      // Formatting stays a direct edit; it ends a run of typing.
      mode.run = null;
      return plain(d, op);
    }
    case "split_block":
      mode.run = null;
      return suggestSplit(d, mode, op);
    case "merge_block":
      mode.run = null;
      return suggestJoin(d, mode, op);
    case "set_block":
      mode.run = null;
      // Block suggestions are written by suggestion mode itself and cleared by the review commands
      // (which are direct): a raw op could clear another author's suggestion or claim another author.
      if (op.suggestion !== undefined) return fail("suggestion_unsupported", "An edit can't set or clear a block suggestion in suggestion mode.", "Accept or reject suggestions with acceptSuggestion or rejectSuggestion, and leave suggestion out of set_block.");
      return suggestBlockChange(d, mode, op);
    case "insert_block":
      mode.run = null;
      return suggestInsertedBlock(d, mode, op);
    case "remove_block":
      mode.run = null;
      return suggestBlockRemoval(d, mode, op);
    case "move_block":
      mode.run = null;
      return suggestMove(d, mode, op);
    default:
      return plain(d, op);
  }
}

// Block suggestions.

/** Whether a block suggestion is by `actor` (same kind and id). */
export function isOwnSuggestion(suggestion: BlockSuggestion, actor: Actor): boolean {
  const author: unknown = suggestion.author;
  return isPlainObject(author) && author.kind === actor.kind && author.id === actor.id;
}

/** What tells which suggestion a block carries. Not its content or children: those may change in place, and keeping them would make every edit copy them. */
export type BlockWithSuggestion = Pick<Block, "id" | "type" | "suggestion">;

/** The actor's own pending inserted block that is `id` or holds it, if any: everything in it is the actor's new content. */
function ownInsertedAround(d: Draft, id: BlockId, actor: Actor): BlockWithSuggestion | undefined {
  const inserted = insertedAround(d, id);
  return inserted && isOwnSuggestion(inserted.suggestion!, actor) ? inserted : undefined;
}

/**
 * The pending inserted block (by anyone) that is `id` or holds it, if any. Rejecting it removes what is
 * new in it. A block suggested to move into it, or split off one that was there before, isn't new with
 * it, and neither is anything else it `holdsKept` that carries no suggestion to insert it.
 */
export function insertedAround(d: Draft, id: BlockId): BlockWithSuggestion | undefined {
  const view = d.run.view;
  let isUnmarked = false;
  for (let current: BlockId | null = id; current !== null; current = placeOf(view, current)?.parentId ?? null) {
    const block = peekBlock(view, current);
    if (!block) return undefined;
    if (block.suggestion?.kind === "insert") return block.suggestion.holdsKept && isUnmarked ? undefined : block;
    if (block.suggestion?.kind === "move" || block.suggestion?.kind === "split") return undefined;
    isUnmarked ||= standsAlone(d, block);
  }
  return undefined;
}

/** Whether a block can stand on its own, unlike a list item or a table row, which only shape what is in them. */
function standsAlone(d: Draft, block: BlockWithSuggestion): boolean {
  return d.state.schema.topLevel.has(block.type);
}

/**
 * Before something that was there already, or is put there directly, goes into `parentId`, for each pending
 * inserted block that is or holds it: from here on, only the blocks in it that carry its suggestion are new, so the ones in it now
 * get that suggestion. What carries none (also when a concurrent edit took it away) is kept when that block is rejected.
 * `isKept` tells of blocks in it now that aren't new either.
 */
export function holdKept(d: Draft, parentId: BlockId | null, isKept?: (id: BlockId) => boolean): Result {
  if (parentId === null) return ok();
  // Marking what is new in one gives the containers in it that suggestion too, down to the innermost.
  for (let around = insertedAround(d, parentId); around && !around.suggestion!.holdsKept; around = insertedAround(d, parentId)) {
    const held = holdKeptIn(d, around, isKept);
    if (!held.ok) return held;
  }
  return ok();
}

function holdKeptIn(d: Draft, around: BlockWithSuggestion, isKept?: (id: BlockId) => boolean): Result {
  const insert = around.suggestion!;
  const marked = markAsNew(d, peekBlock(d.run.view, around.id)!.children ?? [], insert, isKept);
  if (!marked.ok) return marked;
  return plain(d, { type: "set_block", blockId: around.id, suggestion: { ...insert, holdsKept: true } });
}

/** Gives `blocks`, and what is in those of them that can't stand alone, the suggestion `insert` where they have none and aren't kept. */
export function markAsNew(d: Draft, blocks: readonly Block[], insert: BlockSuggestion, isKept?: (id: BlockId) => boolean): Result {
  // All found before the first change: the blocks are only here to look at.
  const ids: BlockId[] = [];
  const stack: Block[] = [...blocks];
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.suggestion !== undefined || isKept?.(block.id)) continue;
    if (standsAlone(d, block)) ids.push(block.id);
    else for (const child of block.children ?? []) stack.push(child);
  }
  for (const blockId of ids) {
    const marked = plain(d, { type: "set_block", blockId, suggestion: insert });
    if (!marked.ok) return marked;
  }
  return ok();
}

/** The text at `kept` (in order) of a block that is new with `inserted` isn't part of that suggestion: the rest becomes inserted text of that suggestion, and the block itself is kept. */
export function keepText(d: Draft, id: BlockId, inserted: BlockWithSuggestion, kept: readonly TextRange[]): Result {
  const { suggestion, author } = inserted.suggestion!;
  const mark = { type: INSERTION_MARK, attrs: { suggestion, author: author as unknown as Attrs } };
  // The stretches around it that no insertion covers yet.
  const stretches: { from: number; to: number }[] = [];
  let at = 0;
  let next = 0;
  for (const inline of blockOf(d.run.view, id)!.content!) {
    const end = at + inlineLength(inline);
    const isInserted = inline.marks?.some((own) => own.type === INSERTION_MARK);
    while (at < end) {
      while (next < kept.length && kept[next]!.to <= at) next++;
      const range = kept[next];
      const stop = Math.min(end, range ? (range.from > at ? range.from : range.to) : end);
      if (!isInserted && !(range && range.from <= at)) {
        const last = stretches[stretches.length - 1];
        if (last?.to === at) last.to = stop;
        else stretches.push({ from: at, to: stop });
      }
      at = stop;
    }
  }
  // A schema without the mark can't tell the two apart: all of it is kept.
  if (d.state.schema.marks.has(INSERTION_MARK)) {
    for (const stretch of stretches) {
      const marked = plain(d, { type: "add_mark", blockId: id, ...stretch, mark });
      if (!marked.ok) return marked;
    }
  }
  const parentId = placeOf(d.run.view, id)!.parentId;
  const held = holdKept(d, parentId);
  if (!held.ok) return held;
  // Someone else's suggestion on it says that it isn't new.
  return shellOf(d.run.view, id)!.suggestion?.kind === "insert" ? plain(d, { type: "set_block", blockId: id, suggestion: null }) : ok();
}

/** Gives a block that was put in `around` as part of it that suggestion, where `around` holds blocks that are not. */
function markNewIn(d: Draft, id: BlockId, around: BlockWithSuggestion): Result {
  if (!around.suggestion!.holdsKept) return ok();
  const { holdsKept: _holdsKept, ...insert } = around.suggestion!;
  return markAsNew(d, [peekBlock(d.run.view, id)!], insert);
}

/** The outermost block suggested for removal (by anyone) that is `id` or holds it, if any. Accepting it removes everything in it. */
export function removedAround(view: DocView, id: BlockId): BlockWithSuggestion | undefined {
  let found: BlockWithSuggestion | undefined;
  let current: BlockId | null = id;
  while (current !== null) {
    const block = peekBlock(view, current);
    if (!block) break;
    if (block.suggestion?.kind === "remove") found = block;
    current = placeOf(view, current)?.parentId ?? null;
  }
  return found;
}

/** Whether the actor has suggested removing `id` or a block that holds it. */
function isRemovedBy(view: DocView, id: BlockId, actor: Actor): boolean {
  let current: BlockId | null = id;
  while (current !== null) {
    const block = peekBlock(view, current);
    if (!block) return false;
    if (block.suggestion?.kind === "remove" && isOwnSuggestion(block.suggestion, actor)) return true;
    current = placeOf(view, current)?.parentId ?? null;
  }
  return false;
}

/** The nearest text block before (or after) `id`, not inside it, that isn't suggested for removal. */
export function keptTextNear(view: DocView, id: BlockId, side: "before" | "after"): Block | undefined {
  // Sibling by sibling, so a long run of removed blocks costs one look at each.
  const step = side === "before" ? -1 : 1;
  let current: BlockId | null = removedAround(view, id)?.id ?? id;
  while (current !== null) {
    const place: BlockPlace | undefined = placeOf(view, current);
    if (!place) return undefined;
    const siblings = peekSiblings(view, place.parentId);
    for (let i = place.index + step; i >= 0 && i < siblings.length; i += step) {
      const text = keptTextIn(siblings[i]!, side === "before" ? "last" : "first");
      if (text) return text;
    }
    current = place.parentId;
  }
  return undefined;
}

/** The first (or last) text block at or inside `block` that isn't suggested for removal. */
function keptTextIn(block: Block, end: "first" | "last"): Block | undefined {
  // One place per level, so finding the first of many children looks at no more than it.
  const levels: { readonly blocks: readonly Block[]; next: number }[] = [{ blocks: [block], next: 0 }];
  while (levels.length > 0) {
    const level = levels[levels.length - 1]!;
    if (level.next === level.blocks.length) {
      levels.pop();
      continue;
    }
    const at = level.next++;
    const current = level.blocks[end === "first" ? at : level.blocks.length - 1 - at]!;
    if (current.suggestion?.kind === "remove") continue;
    if (current.content) return current;
    if (current.children) levels.push({ blocks: current.children, next: 0 });
  }
  return undefined;
}

function goingAway(blockId: BlockId) {
  return fail("suggestion_unsupported", `Block "${blockId}" is suggested for removal: accepting that would remove what is added to it.`, "Reject that suggestion first (findBlockSuggestions lists it), or add the content outside the block.", { blockId });
}

/** Refuses to join text into a block that only keeps a former place: it goes when the move is resolved, maybe at this moment by someone else, with all that is in it. */
export function joinsFormerPlace(blockId: BlockId) {
  return fail("suggestion_unsupported", `Block "${blockId}" only keeps the former place of a block suggested to move: text joined into it would go with it.`, "Accept or reject the move first (findBlockSuggestions lists it), or remove the line itself.", { blockId });
}

/** A new block suggestion by the mode's actor, under the id shared by this transaction's block suggestions. */
function blockSuggestionOf(mode: SuggestionMode, kind: BlockSuggestion["kind"], details: { from?: BlockId; moved?: BlockId; contentHash?: string; previous?: BlockSuggestion["previous"] } = {}): BlockSuggestion {
  mode.blockSuggestion ??= newSuggestionId();
  return { kind, suggestion: mode.blockSuggestion, author: authorOf(mode.actor) as unknown as Actor, ...details };
}

/** What `block` holds, for a suggestion to remove it. A line whose text was all struck first held nothing. */
function contentHashOf(d: Draft, block: Block): string {
  return d.suggest!.emptied?.has(block.id) && block.content?.every(isStruck) ? EMPTY_LINE_HASH : removalHash(block, d.state.schema);
}

/** The one suggestion, of `actor`, that strikes all of a line's text. */
function soleOwnDeletion(block: Block, actor: Actor): string | undefined {
  const ids = new Set<unknown>();
  for (const inline of block.content ?? []) {
    for (const mark of inline.marks ?? []) {
      if (mark.type !== DELETION_MARK) continue;
      const author = mark.attrs?.author;
      if (!isPlainObject(author) || author.kind !== actor.kind || author.id !== actor.id) return undefined;
      ids.add(mark.attrs?.suggestion);
    }
  }
  const [id] = ids;
  return ids.size === 1 && typeof id === "string" ? id : undefined;
}

/** Removes a line that reads as empty: while suggesting, the text in it may be struck. What someone writes in it later is not part of that. */
export function removeEmptied(d: Draft, blockId: BlockId): void {
  if (d.suggest) (d.suggest.emptied ??= new Set()).add(blockId);
  step(d, { type: "remove_block", blockId });
}

/** The suggestion to remove `block`, which gets the type it had before its own pending change, if any. */
function removalOf(d: Draft, block: Block): BlockSuggestion {
  const mode = d.suggest!;
  (mode.removed ??= new Set()).add(block.id);
  const previous = pendingSuggestion(block)?.previous;
  const removal = blockSuggestionOf(mode, "remove", { contentHash: contentHashOf(d, previous ? { ...block, type: previous.blockType, attrs: previous.attrs ?? {} } : block) });
  // Goes with its text, whichever suggestion is resolved first.
  const struck = mode.emptied?.has(block.id) ? soleOwnDeletion(block, mode.actor) : undefined;
  return struck === undefined ? removal : { ...removal, suggestion: struck };
}

/** Whether a block holds a suggestion of a kind this version doesn't know, which a new one would replace for good. */
function holdsUnreadable(block: Block): boolean {
  return block.suggestion !== undefined && pendingSuggestion(block) === undefined;
}

function pendingChange(block: BlockWithSuggestion) {
  const blockId = block.id;
  if (holdsUnreadable(block)) {
    return fail("suggestion_unsupported", `Block "${blockId}" holds a suggestion this version can't read, and a new one would replace it.`, "Resolve that suggestion in the newer app that made it, or turn suggestion mode off to edit the block directly.", { blockId });
  }
  return fail("suggestion_unsupported", `Block "${blockId}" already has a pending suggested change.`, "Accept or reject that suggestion first (findBlockSuggestions lists it).", { blockId });
}

/** The block `block` would be part of once every join is accepted: the text block before a run of suggested joins. */
export function joinHost(view: DocView, block: Block): Block | undefined {
  let current: Block | undefined = block;
  while (current && current.suggestion?.kind === "join") current = keptTextNear(view, current.id, "before");
  return current;
}

/** Whether the line goes on after `block`, in text that is suggested to join it. */
export function isJoinedByTextAfter(view: DocView, block: Block): boolean {
  for (let next = keptTextNear(view, block.id, "after"); next?.suggestion?.kind === "join"; next = keptTextNear(view, next.id, "after")) {
    if (!next.content!.every(isStruck)) return true;
  }
  return false;
}

/** The text blocks that make one line with `block` once every join is accepted, in order. */
export function joinedRun(view: DocView, block: Block): Block[] {
  const run: Block[] = [block];
  for (let first = block; first.suggestion?.kind === "join"; ) {
    const before = keptTextNear(view, first.id, "before");
    if (!before) break;
    run.push((first = before));
  }
  run.reverse();
  for (let next = keptTextNear(view, block.id, "after"); next?.suggestion?.kind === "join"; next = keptTextNear(view, next.id, "after")) run.push(next);
  return run;
}

function suggestSplit(d: Draft, mode: SuggestionMode, op: Extract<Operation, { type: "split_block" }>): Result {
  const view = d.run.view;
  const target = typeof op.blockId === "string" ? blockOf(view, op.blockId) : undefined;
  if (!target?.content) return plain(d, op);
  const removed = removedAround(view, target.id);
  if (removed) return goingAway(removed.id);
  // Inside a pending new block (anyone's) the new block is new content too: rejecting that block
  // removes both, and no split of it can be left behind holding its text.
  const inserted = insertedAround(d, target.id);
  let split = op;
  // Text that joins the block before once accepted splits off as that block's type, as it would there.
  if (!inserted && target.suggestion?.kind === "join") {
    const host = joinHost(view, target);
    // Once joined, the new block would be in that block's container, which it can't be put in from here.
    if (host && placeOf(view, host.id)?.parentId !== placeOf(view, target.id)?.parentId) return suggestionUnsupported("splitting text that is suggested to join a block in another container");
    if (host && op.newBlockType === undefined && (host.type !== target.type || !attrsEqual(host.attrs, target.attrs))) split = { ...op, newBlockType: host.type, newBlockAttrs: host.attrs ?? {} };
  }
  const result = plain(d, split);
  if (!result.ok) return result;
  // Splits made off this block before now follow its tail, which the new block holds.
  const repointed = mode.isAddingLines ? ok() : repointSplits(d, target.id, op.newBlockId);
  if (!repointed.ok) return repointed;
  // Inside a new container the new block is new already; split off a new block it is part of that block's suggestion.
  if (inserted && inserted.id !== target.id) return ok();
  const suggestion = inserted ? inserted.suggestion! : blockSuggestionOf(mode, "split", { from: target.id });
  return plain(d, { type: "set_block", blockId: op.newBlockId, suggestion });
}

/** The suggested splits made off a block. */
function splitsMadeOff(d: Draft, from: BlockId): BlockId[] {
  return (d.splitOrigins ??= new SplitOrigins(d.run)).madeOff(from);
}

/** Points every split suggestion made off `from` at `to` instead. */
function repointSplits(d: Draft, from: BlockId, to: BlockId): Result {
  return pointSplits(d, splitsMadeOff(d, from).filter((id) => id !== to), to);
}

function pointSplits(d: Draft, splits: readonly BlockId[], to: BlockId): Result {
  for (const blockId of splits) {
    const moved = plain(d, { type: "set_block", blockId, suggestion: { ...peekBlock(d.run.view, blockId)!.suggestion!, from: to } });
    if (!moved.ok) return moved;
  }
  return ok();
}

/**
 * Runs `add`, which splits lines off the end of block `id`, each off the one before, and returns the last.
 * Splits made off `id` before then follow that one, pointed there once instead of again for every line.
 */
export function addLinesAfter(d: Draft, id: BlockId, add: () => BlockId): Result {
  const mode = d.suggest;
  if (!mode) {
    add();
    return ok();
  }
  const splits = splitsMadeOff(d, id);
  mode.isAddingLines = true;
  let last: BlockId;
  try {
    last = add();
  } finally {
    delete mode.isAddingLines;
  }
  return pointSplits(d, splits, last);
}

/** A join made for real: split suggestions that point at the joined block now point at the block it joined. */
function joinForReal(d: Draft, op: Extract<Operation, { type: "merge_block" }>): Result {
  // Text of the actor's own change that is taken back into a block they suggested removing goes with it, unless someone else changed that block.
  const mode = d.suggest!;
  const into = mode.removed?.has(op.intoBlockId) ? undefined : blockOf(d.run.view, op.intoBlockId);
  const removal = into?.suggestion?.kind === "remove" && isOwnSuggestion(into.suggestion, mode.actor) ? into.suggestion.contentHash : undefined;
  if (into && removal !== undefined && matchesRemovalHash(into, removal, d.state.schema)) (mode.removed ??= new Set()).add(into.id);
  // Text that isn't new, joining a suggested new block, stays when that block is rejected.
  const inserted = insertedAround(d, op.blockId) ? undefined : insertedAround(d, op.intoBlockId);
  const start = contentLength(blockOf(d.run.view, op.intoBlockId)!.content!);
  const result = plain(d, op);
  if (!result.ok) return result;
  const end = contentLength(blockOf(d.run.view, op.intoBlockId)!.content!);
  const kept = inserted && end > start ? keepText(d, op.intoBlockId, inserted, [{ from: start, to: end }]) : ok();
  return kept.ok ? repointSplits(d, op.blockId, op.intoBlockId) : kept;
}

function suggestJoin(d: Draft, mode: SuggestionMode, op: Extract<Operation, { type: "merge_block" }>): Result {
  const view = d.run.view;
  const source = typeof op.blockId === "string" ? blockOf(view, op.blockId) : undefined;
  const into = typeof op.intoBlockId === "string" ? blockOf(view, op.intoBlockId) : undefined;
  if (!source?.content || !into?.content || source.id === into.id) return plain(d, op);
  // What is suggested for removal is gone already: nothing of it joins, and nothing joins it.
  if (isRemovedBy(view, source.id, mode.actor)) return ok();
  const removed = removedAround(view, into.id);
  if (removed) return goingAway(removed.id);
  const sourceInserted = ownInsertedAround(d, source.id, mode.actor);
  if (sourceInserted && ownInsertedAround(d, into.id, mode.actor)) return joinForReal(d, op);
  const pending = pendingSuggestion(source);
  const isOwn = pending !== undefined && isOwnSuggestion(pending, mode.actor);
  // Joining an own suggested split back to where it came from takes the suggestion back.
  if (isOwn && pending.kind === "split" && pending.from === into.id) return joinForReal(d, op);
  if (sourceInserted) {
    // Own new text joins the block before as a suggested insertion there, so rejecting still takes it out.
    // What someone else suggested in it stays theirs alone.
    const { content } = source;
    const stretches = piecesOf(content, 0, contentLength(content), mode.actor, () => true, true).filter((piece) => piece.kind === "remove");
    if (stretches.length > MAX_REMOVAL_PIECES || stretches.length * content.length > MAX_BLOCK_WORK) {
      return fail("suggestion_unsupported", "The block holds too many separate stretches of text suggested by others to join it to another.", "Resolve some suggestions first.", { pieces: stretches.length, inlines: content.length });
    }
    const mark: Mark = { type: INSERTION_MARK, attrs: { suggestion: sourceInserted.suggestion!.suggestion, author: authorOf(mode.actor) } };
    for (const { from, to } of stretches) {
      const marked = plain(d, { type: "add_mark", blockId: source.id, from, to, mark });
      if (!marked.ok) return marked;
    }
    return joinForReal(d, op);
  }
  if (isOwn && pending.kind === "join") return ok();
  if (isOwn && pending.kind === "split") {
    const origin = originOf(view, source);
    if (origin && isOwnRemoval(origin, mode.actor) && keptTextNear(view, origin.id, "before")?.id === into.id) {
      // The first half is suggested for removal, and the second joins the block before it: the block is
      // made whole again with the first half's text struck, and joins as a whole.
      const struck = strikeInstead(d, mode, origin);
      if (!struck.ok) return struck;
      const whole = joinForReal(d, { type: "merge_block", blockId: source.id, intoBlockId: origin.id });
      return whole.ok ? suggestJoin(d, mode, { type: "merge_block", blockId: origin.id, intoBlockId: into.id }) : whole;
    }
  }
  if (isOwn && pending.kind === "move") {
    // Joined to the block it would join in its former place too: the move is taken back, and the join suggested there.
    // Back in a container suggested for removal, its text would go with it.
    const spot = formerPlaceOf(view, source);
    const spotParent = spot ? placeOf(view, spot.id)!.parentId : null;
    const removedHome = spotParent === null ? undefined : removedAround(view, spotParent);
    if (removedHome) return pendingChange(removedHome);
    const back = putBack(d, source);
    if (!back.ok) return back;
    return keptTextNear(view, source.id, "before")?.id === into.id ? suggestJoin(d, mode, op) : pendingChange(source);
  }
  if (keptTextNear(view, source.id, "before")?.id !== into.id) return suggestionUnsupported("joining blocks that are not next to each other");
  // Suggested to join that block already, by anyone, as with a block already suggested for removal.
  if (pending?.kind === "join") return ok();
  mode.mayHoldJoins = true;
  // Accepting the join moves the text into the block before. Into a suggested new block itself that
  // is safe (see mergeText in commands.ts); inside a suggested new container it is not.
  const intoInserted = insertedAround(d, into.id);
  if (intoInserted && intoInserted.id !== into.id && intoInserted.id !== insertedAround(d, source.id)?.id) return suggestionUnsupported("joining text into a block inside a suggested new block");
  if (isOwn && pending.kind === "set" && pending.previous) {
    // The suggested type change goes with the join: rejecting the join gives back the block as it was.
    return plain(d, { type: "set_block", blockId: source.id, blockType: pending.previous.blockType, attrs: pending.previous.attrs ?? {}, suggestion: blockSuggestionOf(mode, "join") });
  }
  if (source.suggestion !== undefined) return pendingChange(source);
  return plain(d, { type: "set_block", blockId: source.id, suggestion: blockSuggestionOf(mode, "join") });
}

function isOwnRemoval(block: Block, actor: Actor): boolean {
  return block.suggestion?.kind === "remove" && isOwnSuggestion(block.suggestion, actor);
}

/** Strikes all of a text block's text under suggestion `id`, taking out the actor's own insertions in it. */
function strikeAll(d: Draft, mode: SuggestionMode, block: Block, id: string): Result {
  const length = contentLength(block.content!);
  if (length === 0) return ok();
  const range = mode.rangeDeletion;
  mode.rangeDeletion = id;
  const result = suggestRemoval(d, mode, { type: "remove_inline", blockId: block.id, offset: 0, length });
  if (range === undefined) delete mode.rangeDeletion;
  else mode.rangeDeletion = range;
  mode.run = null;
  return result;
}

/** Turns the actor's suggested removal of a text block into the same suggestion on its text, so other text can join the block. */
function strikeInstead(d: Draft, mode: SuggestionMode, block: Block): Result {
  const id = block.suggestion!.suggestion;
  const cleared = plain(d, { type: "set_block", blockId: block.id, suggestion: null });
  return cleared.ok ? strikeAll(d, mode, block, id) : cleared;
}

/** The text block an own suggested split can be joined back into: the one it was split from. */
function originOf(view: DocView, split: Block): Block | undefined {
  const from = split.suggestion?.kind === "split" ? split.suggestion.from : undefined;
  const origin = from === undefined ? undefined : blockOf(view, from);
  return origin?.content ? origin : undefined;
}

/**
 * The first block in `block` (itself included, at any depth) with a pending change by someone else,
 * or a suggestion this version can't read, which removing `block` would drop. What someone else
 * suggested removing is no such change: it goes either way.
 */
function othersChangeIn(block: Block, actor: Actor): Block | undefined {
  const stack: Block[] = [block];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const pending = pendingSuggestion(current);
    if (pending?.kind === "remove") continue;
    if (holdsUnreadable(current) || (pending && !isOwnSuggestion(pending, actor))) return current;
    const children = current.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
  }
  return undefined;
}

function suggestBlockRemoval(d: Draft, mode: SuggestionMode, op: Extract<Operation, { type: "remove_block" }>): Result {
  const view = d.run.view;
  const found = typeof op.blockId === "string" ? peekBlock(view, op.blockId) : undefined;
  if (!found) return plain(d, op);
  const inserted = ownInsertedAround(d, found.id, mode.actor);
  const isNew = inserted !== undefined;
  if (!isNew) {
    // Suggested for removal already, by anyone, as with text already struck.
    if (removedAround(view, found.id)) return ok();
    // Also a cell whose blocks were moved out first, as merging cells does.
    if (isTableStructureType(found.type) && found.type !== "table") return suggestionUnsupported("changing the structure of a table");
    // The edit moved all of another author's new container out again: an empty one can't stay.
    if (found.children?.length === 0) return plain(d, op);
    // So is a container with nothing left in it; one suggested to move goes back, so it is not removed with what it moved into.
    if (isGone(found)) return found.suggestion?.kind === "move" && isOwnSuggestion(found.suggestion, mode.actor) ? putBack(d, found) : ok();
  }
  // From here on it is still read after changes to what it holds.
  const block = blockOf(view, found.id)!;
  const pending = pendingSuggestion(block);
  // Someone else suggested words in it, which would go with it.
  if (isNew && holdsOthersInsertion(block, mode.actor)) return pendingChange(block);
  const kept = isNew ? notNewTo(d, block, mode.actor, inserted.suggestion!.holdsKept === true) : [];
  if (kept.length > 0 && block.suggestion?.kind !== "insert" && !standsAlone(d, block)) {
    if (isTableStructureType(block.type)) return suggestionUnsupported("changing the structure of a table");
    // The list around the item stays, and so does the item, for what isn't new in it.
    const removed = removeEach(d, mode, block);
    return removed.ok && blockOf(view, block.id)?.children?.length === 0 ? plain(d, op) : removed;
  }
  if (!isNew) {
    const others = othersChangeIn(block, mode.actor);
    if (others) return pendingChange(others);
  }
  // Text suggested to join this block no longer does: it is not what is being removed.
  const after = keptTextNear(view, block.id, "after");
  if (after?.suggestion?.kind === "join") {
    const host = joinHost(view, after);
    if (host && isWithin(view, host.id, block.id)) {
      if (isOwnSuggestion(after.suggestion, mode.actor)) {
        const cleared = plain(d, { type: "set_block", blockId: after.id, suggestion: null });
        if (!cleared.ok) return cleared;
      } else if (!isNew) return pendingChange(after);
    }
  }
  // Text in it that is suggested to join a block before it is no longer in it; a range that covers both takes it all.
  const first = !isNew && block.children && mode.rangeDeletion === undefined ? keptTextIn(block, "first") : undefined;
  if (first?.suggestion?.kind === "join") return pendingChange(first);
  if (isNew) {
    for (const carried of kept) {
      if (carried.suggestion && !isOwnSuggestion(carried.suggestion, mode.actor)) return pendingChange(carried);
      if (ownInsertedAround(d, carried.id, mode.actor)) return pendingChange(carried);
      const removed = suggestBlockRemoval(d, mode, { type: "remove_block", blockId: carried.id });
      if (!removed.ok) return removed;
    }
    // Only once all have gone back: one may go back into another that was still in here.
    for (const carried of kept) {
      // With no former place to go back to, it is suggested for removal beside this block, not gone with it.
      if (!blockOf(view, carried.id) || !isWithin(view, carried.id, block.id)) continue;
      const lifted = liftOut(d, carried.id, block.id);
      if (!lifted.ok) return lifted;
      if (!lifted.value) return pendingChange(carried);
    }
    if (!blockOf(view, block.id)) return ok();
    const gone = plain(d, op);
    if (gone.ok) noteLeavingBlock(d, mode, block, true);
    return gone;
  }
  if (block.type !== "table" && pending?.kind !== "move" && keepsFormerPlace(block)) {
    // A block moved out of it may still go back in: what is left in it is removed piece by piece, and it goes with the last.
    return removeEach(d, mode, block);
  }
  // Removing a block suggested to move removes it where it was.
  if (pending?.kind === "move") return putBack(d, block, { suggestion: removalOf(d, block) });
  if (pending?.kind === "split") {
    const origin = originOf(view, block);
    if (origin) return removeSplit(d, mode, block, origin);
  }
  // The item would have to be what it was before its list is.
  if (pending?.kind === "set" && isListItemType(d, block.type) && changesItemType(d, placeOf(view, block.id)!.parentId)) return suggestionUnsupported("removing an item from a list whose type is suggested to change");
  // A suggested type change goes with the removal: rejecting it gives back the block as it was.
  const before = pending?.kind === "set" && pending.previous ? { blockType: pending.previous.blockType, attrs: pending.previous.attrs ?? {} } : {};
  const marked = plain(d, { type: "set_block", blockId: block.id, ...before, suggestion: removalOf(d, block) });
  if (marked.ok) noteLeavingBlock(d, mode, block, false);
  return marked.ok && pending?.kind === "set" ? fitItems(d, block.id) : marked;
}

/** Suggests removing each block in a container, which itself stays. */
function removeEach(d: Draft, mode: SuggestionMode, container: Block): Result {
  for (const child of container.children!) {
    // What kept the place of a block in here goes when that block is put back to be removed.
    if (!blockOf(d.run.view, child.id)) continue;
    const removed = suggestBlockRemoval(d, mode, { type: "remove_block", blockId: child.id });
    if (!removed.ok) return removed;
  }
  return ok();
}

/** Suggests removing an own suggested split: the split is taken back, and the text it moved is struck in the block it came from. */
function removeSplit(d: Draft, mode: SuggestionMode, split: Block, origin: Block): Result {
  if (origin.suggestion?.kind === "remove" && !isOwnSuggestion(origin.suggestion, mode.actor)) return pendingChange(origin);
  mode.splitsTakenBack = (mode.splitsTakenBack ?? 0) + 1;
  if (mode.splitsTakenBack > MAX_SPLITS_TAKEN_BACK) return fail("suggestion_unsupported", `The range holds more than ${MAX_SPLITS_TAKEN_BACK} blocks of your own suggested splits, more than one removal can take back.`, "Remove fewer blocks at once, or resolve some suggestions first.");
  mode.blockSuggestion ??= newSuggestionId();
  const struck = strikeAll(d, mode, split, mode.blockSuggestion);
  if (!struck.ok) return struck;
  // An inline atom the schema doesn't know is never struck, so it can't be suggested for removal this way.
  if (!blockOf(d.run.view, split.id)!.content!.every(isStruck)) return pendingChange(split);
  return joinForReal(d, { type: "merge_block", blockId: split.id, intoBlockId: origin.id });
}

function suggestBlockChange(d: Draft, mode: SuggestionMode, op: Extract<Operation, { type: "set_block" }>): Result {
  const view = d.run.view;
  const block = typeof op.blockId === "string" ? blockOf(view, op.blockId) : undefined;
  // Whatever the edit lacks is reported by the plain apply.
  if (!block || (op.blockType !== undefined && typeof op.blockType !== "string") || (op.attrs !== undefined && !isPlainObject(op.attrs))) return plain(d, op);
  if (isRemovedBy(view, block.id, mode.actor)) return ok();
  if (ownInsertedAround(d, block.id, mode.actor)) return plain(d, op);
  const pending = pendingSuggestion(block);
  const isOwn = pending !== undefined && isOwnSuggestion(pending, mode.actor);
  // An own suggested split is a new block: its type is the actor's to set.
  if (isOwn && pending.kind === "split") return plain(d, op);
  const type = op.blockType ?? block.type;
  const attrs = op.attrs !== undefined ? op.attrs : block.attrs;
  if (isOwn && (pending.kind === "set" || pending.kind === "move") && pending.previous) {
    // Changing it again keeps the type from before the first change; changing it back takes the suggestion back.
    const isBack = pending.previous.blockType === type && attrsEqual(pending.previous.attrs, attrs);
    if (!isBack) return plain(d, op);
    const { previous: _previous, ...move } = pending;
    return plain(d, { ...op, suggestion: pending.kind === "move" ? move : null });
  }
  if (type === block.type && attrsEqual(attrs, block.attrs)) return plain(d, op);
  const { listItems } = d.state.schema;
  if (listItems.get(type) !== listItems.get(block.type) && peekBlock(view, block.id)!.children?.some((child) => child.suggestion?.kind === "remove")) {
    // What is suggested for removal keeps its type, which the changed list can't hold.
    return suggestionUnsupported("changing the type of a list with an item suggested to be removed or moved");
  }
  if (block.suggestion !== undefined && !(isOwn && pending.kind === "move")) return pendingChange(block);
  const previous = { blockType: block.type, ...(block.attrs !== undefined && Object.keys(block.attrs).length > 0 ? { attrs: block.attrs } : {}) };
  // A block suggested to move keeps that suggestion, which holds both changes.
  return plain(d, { ...op, suggestion: pending ? { ...pending, previous } : blockSuggestionOf(mode, "set", { previous }) });
}

/** Whether nothing is left in a container once the removals suggested in it are accepted. */
export function holdsOnlyRemoved(container: Block): boolean {
  const children = container.children ?? [];
  // From the end: a range is removed from its start on, so the last child is the one still there.
  for (let i = children.length - 1; i >= 0; i--) if (!isGone(children[i]!)) return false;
  return children.length > 0;
}

/** Whether a block is suggested for removal, or holds only blocks that are. */
export function isGone(block: Block): boolean {
  return block.suggestion?.kind === "remove" || (block.children !== undefined && holdsOnlyRemoved(block));
}

/** Whether a block somewhere in `container` keeps the former place of a block suggested to move. */
function keepsFormerPlace(container: Block): boolean {
  const stack: Block[] = [...(container.children ?? [])];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.suggestion?.kind === "remove" && current.suggestion.moved !== undefined) return true;
    for (const child of current.children ?? []) stack.push(child);
  }
  return false;
}

/**
 * The blocks in `container` that rejecting its suggested insert must not remove: those that are not
 * new with it (see `insertedAround`), and, unless their suggestion is in `resolving` too, those someone
 * else suggested in it. What they hold goes with them.
 */
export function notNewIn(d: Draft, container: Block, resolving: ReadonlySet<string>): Block[] {
  const own = container.suggestion?.suggestion;
  const isOther = (id: unknown) => id !== own && typeof id === "string" && !resolving.has(id);
  return keptIn(d, container, container.suggestion?.holdsKept === true, (suggestion) => isOther(suggestion.suggestion), (block) => otherInsertionIn(block, isOther) !== undefined);
}

/** The blocks in `container`, part of the actor's own new content, that aren't theirs to remove. `holdsKept`: what the new block around it says. */
function notNewTo(d: Draft, container: Block, actor: Actor, holdsKept: boolean): Block[] {
  return keptIn(d, container, holdsKept, (suggestion) => !isOwnSuggestion(suggestion, actor), (block) => holdsOthersInsertion(block, actor));
}

function keptIn(d: Draft, container: Block, isHolding: boolean, isOthers: (insert: BlockSuggestion) => boolean, holdsOthersText: (block: Block) => boolean): Block[] {
  const found: Block[] = [];
  const inside = (block: Block, holdsKept: boolean): [Block, boolean][] => (block.children ?? []).map((child): [Block, boolean] => [child, holdsKept]).reverse();
  const stack = inside(container, isHolding);
  while (stack.length > 0) {
    const [current, holdsKept] = stack.pop()!;
    const suggestion = current.suggestion;
    const isNew = suggestion?.kind === "insert" ? !isOthers(suggestion) : suggestion?.kind !== "move" && suggestion?.kind !== "split" && !(holdsKept && standsAlone(d, current));
    if (!isNew || holdsOthersText(current)) found.push(current);
    else for (const child of inside(current, suggestion?.kind === "insert" ? suggestion.holdsKept === true : holdsKept)) stack.push(child);
  }
  return found;
}

/** The first insertion mark in a text block whose suggestion passes `isOther`. */
export function otherInsertionIn(block: Block, isOther: (suggestion: unknown) => boolean): Mark | undefined {
  for (const inline of block.content ?? []) for (const mark of inline.marks ?? []) if (mark.type === INSERTION_MARK && isOther(mark.attrs?.suggestion)) return mark;
  return undefined;
}

/** Moves a block out of `containerId` to right after `after`, or to where that container is, in the nearest block around it that can hold it. False when none can. */
export function liftOut(d: Draft, id: BlockId, containerId: BlockId, after?: BlockId): Result<boolean> {
  const view = d.run.view;
  const { type } = shellOf(view, id)!;
  const next = after === undefined || isWithin(view, after, containerId) ? undefined : placeOf(view, after);
  let to = next && !isWithin(view, after!, id) && mayHold(d, next.parentId, type) ? { parentId: next.parentId, index: next.index + 1 } : placeOf(view, containerId)!;
  // A list can't hold what was in its new item.
  while (to.parentId !== null && !mayHold(d, to.parentId, type)) to = placeOf(view, to.parentId)!;
  if (!mayHold(d, to.parentId, type)) return ok(false);
  // What holds it now may be suggested new too, by a suggestion that is still pending.
  const held = holdKept(d, to.parentId);
  if (!held.ok) return held;
  const moved = addOperation(d, { type: "move_block", blockId: id, parentId: to.parentId, index: to.index });
  return moved.ok ? ok(true) : moved;
}

/** Whether a container (null: the top level) may hold a block of `type`. */
function mayHold(d: Draft, containerId: BlockId | null, type: string): boolean {
  if (containerId === null) return d.state.schema.topLevel.has(type);
  return d.state.schema.blocks.get(shellOf(d.run.view, containerId)!.type)?.children?.includes(type) ?? false;
}

/** An empty block that may stand where `block` stands: one line where text may go, or else the block's own type around one. */
function emptyStandIn(d: Draft, block: Block, parentId: BlockId | null): Block {
  const line = (): Block => ({ id: createBlockId(), type: d.state.schema.defaultBlock, content: [] });
  if (mayHold(d, parentId, d.state.schema.defaultBlock)) return line();
  // Down the first children to the first block that isn't a container, then built from the inside out.
  const chain: Block[] = [];
  for (let current: Block | undefined = block; current; current = current.children?.[0]) chain.push(current);
  let inner: Block | undefined;
  for (let i = chain.length - 1; i >= 0; i--) {
    const { type, attrs, content } = chain[i]!;
    inner = { id: createBlockId(), type, ...(attrs ? { attrs } : {}), ...(content ? { content: [] } : {}), ...(inner ? { children: [inner] } : {}) };
  }
  return inner!;
}

/** The block that keeps the former place of `block`, a block suggested to move, when it is still there. */
function formerPlaceOf(view: DocView, block: BlockWithSuggestion): Block | undefined {
  const from = block.suggestion?.kind === "move" ? block.suggestion.from : undefined;
  const spot = from === undefined ? undefined : blockOf(view, from);
  return spot?.suggestion?.kind === "remove" && spot.suggestion.moved === block.id ? spot : undefined;
}

function suggestMove(d: Draft, mode: SuggestionMode, op: Extract<Operation, { type: "move_block" }>): Result {
  const view = d.run.view;
  const block = typeof op.blockId === "string" ? blockOf(view, op.blockId) : undefined;
  const parentId: unknown = op.parentId ?? null;
  // Whatever the edit lacks is reported by the plain apply.
  if (!block || !Number.isInteger(op.index) || (parentId !== null && (typeof parentId !== "string" || !peekBlock(view, parentId)?.children || isWithin(view, parentId, block.id)))) return plain(d, op);
  const target = parentId as BlockId | null;
  const removed = removedAround(view, block.id);
  if (removed) return pendingChange(removed);
  const removedTarget = target === null ? undefined : removedAround(view, target);
  if (removedTarget) return goingAway(removedTarget.id);
  const place = placeOf(view, block.id)!;
  if (place.parentId === target && place.index === op.index) return ok();
  mode.hasMoves = true;
  // A suggested join is to the block before it, which must stay the same one.
  mode.mayHoldJoins ??= findBlockSuggestions(view.doc).some(({ kind }) => kind === "join");
  const joined = joinAcrossEdge(d, block);
  if (joined) return pendingChange(joined);
  // A block whose former place is in this one could not be put back there from inside it.
  for (let current = target; current !== null; current = placeOf(view, current)!.parentId) {
    const container = shellOf(view, current)!;
    if (goesBackInto(view, container, block.id)) return pendingChange(container);
  }
  const around = target === null ? undefined : insertedAround(d, target);
  const own = ownInsertedAround(d, block.id, mode.actor);
  if (own) {
    // New content moves with its suggestion, or becomes part of the new block it moves to, or, outside one, gets a suggestion of its own.
    const isPart = around !== undefined && isOwnSuggestion(around.suggestion!, mode.actor);
    const held = own.suggestion!.holdsKept ? holdKept(d, target) : ok();
    if (!held.ok) return held;
    const moved = moveApart(d, op, block);
    if (!moved.ok || block.suggestion?.kind === "insert") return moved;
    // Out of a new block that holds kept ones, what is new carries its suggestion already.
    if (isPart) return around.id === own.id || own.suggestion!.holdsKept ? ok() : markNewIn(d, block.id, shellOf(view, around.id)!);
    return plain(d, { type: "set_block", blockId: block.id, suggestion: { ...blockSuggestionOf(mode, "insert"), ...(own.suggestion!.holdsKept ? { holdsKept: true } : {}) } });
  }
  if (isTableStructureType(block.type) && block.type !== "table") return suggestionUnsupported("changing the structure of a table");
  const inserted = insertedAround(d, block.id);
  if (inserted) return pendingChange(inserted);
  // Once the type change is rejected, the list could not hold the item, or the place it left, as it is now.
  if (isListItemType(d, block.type) && (changesItemType(d, place.parentId) || changesItemType(d, target))) return suggestionUnsupported("moving an item in a list whose type is suggested to change");
  const pending = pendingSuggestion(block);
  if (block.suggestion !== undefined && (pending === undefined || !isOwnSuggestion(pending, mode.actor) || pending.kind === "join")) return pendingChange(block);
  const held = holdKept(d, target);
  if (!held.ok) return held;
  let index = op.index;
  let suggestion: BlockSuggestion | undefined;
  if (pending === undefined || pending.kind === "set") {
    const spot = emptyStandIn(d, block, place.parentId);
    if (!isFormerPlace({ ...spot, suggestion: blockSuggestionOf(mode, "remove", { moved: block.id }) })) return suggestionUnsupported("moving a block out of a container that can hold no text");
    const kept = plain(d, { type: "insert_block", parentId: place.parentId, index: place.index + 1, block: { ...spot, suggestion: blockSuggestionOf(mode, "remove", { moved: block.id }) } });
    if (!kept.ok) return kept;
    if (place.parentId === target && index > place.index) index++;
    suggestion = blockSuggestionOf(mode, "move", { from: spot.id, ...(pending?.previous ? { previous: pending.previous } : {}) });
  }
  // Moved into a new block of the actor that is itself in one suggested with this move, each could only be
  // accepted after the other. The move becomes part of the inner one's suggestion.
  const container = target === null ? undefined : ownInsertedAround(d, target, mode.actor);
  const containerId = container?.suggestion!.suggestion;
  if (pending?.kind === "move" && container && containerId !== pending.suggestion) {
    for (let current: BlockId | null = container.id; current !== null; current = placeOf(view, current)!.parentId) {
      const around = shellOf(view, current)!.suggestion;
      if (around?.kind !== "insert" || around.suggestion !== pending.suggestion) continue;
      suggestion = { ...pending, suggestion: containerId! };
      const spot = formerPlaceOf(view, block);
      const joined = spot ? plain(d, { type: "set_block", blockId: spot.id, suggestion: { ...spot.suggestion!, suggestion: containerId! } }) : ok();
      if (!joined.ok) return joined;
      break;
    }
  }
  const moved = moveApart(d, { ...op, index }, block);
  if (!moved.ok) return moved;
  return suggestion ? plain(d, { type: "set_block", blockId: block.id, suggestion }) : ok();
}

function isListItemType(d: Draft, type: string): boolean {
  return [...d.state.schema.listItems.values()].includes(type);
}

/** Whether a list is suggested to change to a type with other items, such as bullets to to-dos. */
function changesItemType(d: Draft, listId: BlockId | null): boolean {
  const list = listId === null ? undefined : shellOf(d.run.view, listId)!;
  const previous = list && pendingSuggestion(list)?.previous;
  const { listItems } = d.state.schema;
  return previous !== undefined && listItems.get(previous.blockType) !== listItems.get(list!.type);
}

/** Whether a block suggested to move goes back into `containerId`: at once, or once the blocks around its former place have gone back too. */
function goesBackInto(view: DocView, block: BlockWithSuggestion, containerId: BlockId): boolean {
  const seen = new Set<BlockId>();
  const stack = [block];
  while (stack.length > 0) {
    const spot = formerPlaceOf(view, stack.pop()!);
    for (let id = spot?.id ?? null; id !== null && !seen.has(id); id = placeOf(view, id)!.parentId) {
      if (id === containerId) return true;
      seen.add(id);
      stack.push(shellOf(view, id)!);
    }
  }
  return false;
}

/** Makes a move, unless it puts the block between a block suggested to join and the one it joins. */
function moveApart(d: Draft, op: Extract<Operation, { type: "move_block" }>, block: Block): Result {
  const moved = plain(d, op);
  if (!moved.ok) return moved;
  const separated = joinAcrossEdge(d, block);
  return separated ? pendingChange(separated) : ok();
}

/** Moves the text after the caret, and what follows it in its item, into the new, empty item right after it (or after what was pasted there). */
export function moveLineEnd(d: Draft, ids: readonly BlockId[], itemId: BlockId, at = 0): void {
  if (d.suggest) d.suggest.isMovingLineEnd = true;
  try {
    ids.forEach((id, index) => step(d, { type: "move_block", blockId: id, parentId: itemId, index: at + index }));
  } finally {
    if (d.suggest) delete d.suggest.isMovingLineEnd;
  }
}

/** The block suggested to join across an edge of `block`, if any: its first text to what is before it, or the text after it to its last. */
function joinAcrossEdge(d: Draft, block: Block): Block | undefined {
  // The text after a block may be far: past every place that the items of a long list left.
  if (!d.suggest!.mayHoldJoins || d.suggest!.isMovingLineEnd) return undefined;
  const view = d.run.view;
  const first = keptTextIn(block, "first");
  if (!first) return undefined;
  const isTakenIn = (line: Block) => d.suggest!.leavesTakenIn === true && line.content!.every(isStruck);
  if (first.suggestion?.kind === "join" && !isTakenIn(first)) return first;
  let after = keptTextNear(view, block.id, "after");
  while (after?.suggestion?.kind === "join" && isTakenIn(after)) after = keptTextNear(view, after.id, "after");
  const host = after?.suggestion?.kind === "join" ? joinHost(view, after) : undefined;
  return host && isWithin(view, host.id, block.id) ? after : undefined;
}

/** Whether someone else has a change to this block itself pending, other than to remove it. */
export function hasOthersChange(block: Block, actor: Actor): boolean {
  const pending = pendingSuggestion(block);
  return pending !== undefined && pending.kind !== "remove" && !isOwnSuggestion(pending, actor);
}

/**
 * Puts a block suggested to move back in its former place, with `suggestion` (default: none) in place
 * of the move. A type changed with the move changes back too, unless `keepsType` or the list it is in then can't hold it. When the former place
 * is gone or can't take the block (a concurrent edit), the block stays where it is.
 */
export function putBack(d: Draft, block: BlockWithSuggestion, { suggestion = null, keepsType = false, spot = formerPlaceOf(d.run.view, block) }: { suggestion?: BlockSuggestion | null; keepsType?: boolean; spot?: Block | undefined } = {}): Result {
  const view = d.run.view;
  const previous = keepsType ? undefined : block.suggestion?.previous;
  if (spot && !isWithin(view, spot.id, block.id)) {
    const to = placeOf(view, spot.id)!;
    const own = placeOf(view, block.id)!;
    const index = own.parentId === to.parentId && own.index < to.index ? to.index - 1 : to.index;
    if ([previous?.blockType ?? block.type, block.type].some((type) => mayHold(d, to.parentId, type)) && addOperation(d, { type: "move_block", blockId: block.id, parentId: to.parentId, index }).ok) {
      const cleared = plain(d, isFormerPlace(blockOf(view, spot.id)!) ? { type: "remove_block", blockId: spot.id } : { type: "set_block", blockId: spot.id, suggestion: null });
      if (!cleared.ok) return cleared;
    }
  }
  const changesBack = previous !== undefined && mayHold(d, placeOf(view, block.id)!.parentId, previous.blockType);
  const back = plain(d, { type: "set_block", blockId: block.id, ...(changesBack ? { blockType: previous.blockType, attrs: previous.attrs ?? {} } : {}), suggestion });
  return back.ok && changesBack ? fitItems(d, block.id) : back;
}

/** Gives the items of a list that got its former type back the type it holds: those that changed with it, and those added since. */
export function fitItems(d: Draft, listId: BlockId): Result {
  const list = blockOf(d.run.view, listId)!;
  const itemType = d.state.schema.listItems.get(list.type);
  if (itemType === undefined) return ok();
  for (const item of list.children ?? []) {
    const { id, type, attrs } = item;
    const suggestion = pendingSuggestion(item);
    if (type === itemType || !isListItemType(d, type)) continue;
    const op = { type: "set_block", blockId: id, blockType: itemType } as const;
    const { previous, ...change } = suggestion ?? {};
    const fitted =
      previous?.blockType === itemType
        ? plain(d, { ...op, attrs: previous.attrs ?? {}, suggestion: suggestion!.kind === "set" ? null : (change as BlockSuggestion) })
        : // One moved here has the type it goes back with.
          plain(d, { ...op, attrs: {}, ...(suggestion?.kind === "move" && !previous ? { suggestion: { ...suggestion, previous: { blockType: type, ...(attrs ? { attrs } : {}) } } } : {}) });
    if (!fitted.ok) return fitted;
  }
  return ok();
}

/** Whether only blocks that are gone lie between a block and its former place. */
function isAtFormerPlace(view: DocView, block: Block): boolean {
  const spot = formerPlaceOf(view, block);
  const from = spot && placeOf(view, spot.id)!;
  const at = placeOf(view, block.id)!;
  if (!from || from.parentId !== at.parentId) return false;
  const siblings = peekSiblings(view, at.parentId);
  const step = from.index > at.index ? 1 : -1;
  for (let i = at.index + step; i !== from.index; i += step) if (!isGone(siblings[i]!)) return false;
  return true;
}

/** What is left to do once a transaction's edits are made: see `SuggestionMode.settle`. */
function settle(d: Draft): Result {
  const settled = settleMoves(d);
  if (!settled.ok || !d.suggest!.removed) return settled;
  // A later edit of the same transaction may have changed what a block holds: a block put back in it, for one.
  for (const id of d.suggest!.removed) {
    const block = blockOf(d.run.view, id);
    const suggestion = block?.suggestion;
    if (!block || suggestion?.kind !== "remove" || suggestion.contentHash === undefined) continue;
    const contentHash = contentHashOf(d, block);
    if (contentHash === suggestion.contentHash) continue;
    const updated = plain(d, { type: "set_block", blockId: id, suggestion: { ...suggestion, contentHash } });
    if (!updated.ok) return updated;
  }
  return ok();
}

/** Takes back the actor's suggested moves whose block is where it came from again. */
function settleMoves(d: Draft): Result {
  const mode = d.suggest!;
  if (!mode.hasMoves) return ok();
  const view = d.run.view;
  const moves = findBlockSuggestions(view.doc).filter((found) => found.kind === "move" && isOwnSuggestion(found, mode.actor)).map((found) => found.blockId);
  // Of neighbours moved back together, the one next to its place goes first: the last when they are before their places, else the first.
  for (const id of [...[...moves].reverse(), ...moves]) {
    const block = blockOf(view, id);
    if (block?.suggestion?.kind !== "move" || !isAtFormerPlace(view, block)) continue;
    const { suggestion, author, previous } = block.suggestion;
    const settled = putBack(d, block, { keepsType: true, suggestion: previous ? { kind: "set", suggestion, author, previous } : null });
    if (!settled.ok) return settled;
  }
  return ok();
}

/** Whether an inline (as given, unchecked) carries an insertion or deletion mark. */
function hasReviewMark(inline: unknown): boolean {
  return isPlainObject(inline) && Array.isArray(inline.marks) && inline.marks.some((mark: unknown) => isPlainObject(mark) && (mark.type === INSERTION_MARK || mark.type === DELETION_MARK));
}

/**
 * What in a block tree would claim another suggestion or author: a `suggestion` field on a block,
 * or an insertion or deletion mark on its text. Iterative, and visits each object once, so any input ends.
 */
function suggestionStateIn(root: unknown): "block suggestion" | "review mark" | null {
  const stack: unknown[] = [root];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const item = stack.pop();
    if (!isPlainObject(item) || seen.has(item)) continue;
    seen.add(item);
    if (item.suggestion !== undefined) return "block suggestion";
    const content = item.content;
    if (Array.isArray(content) && content.some(hasReviewMark)) return "review mark";
    const children = item.children;
    if (Array.isArray(children)) for (let i = 0; i < children.length; i++) stack.push(children[i]);
  }
  return null;
}

function suggestInsertedBlock(d: Draft, mode: SuggestionMode, op: Extract<Operation, { type: "insert_block" }>): Result {
  const block: unknown = op.block;
  if (!isPlainObject(block)) return plain(d, op);
  // A suggestion arriving inside new content would claim another author or suggestion (as a raw review mark would, #561).
  const found = suggestionStateIn(block);
  if (found === "block suggestion") return fail("suggestion_unsupported", "An inserted block can't bring block suggestions of its own in suggestion mode.", "Insert the blocks without suggestion fields.");
  if (found === "review mark") return fail("suggestion_unsupported", "An inserted block can't bring insertion or deletion marks in suggestion mode: its text is new with the block.", "Insert the blocks without insertion and deletion marks.");
  const parentId: unknown = op.parentId;
  const removed = typeof parentId === "string" ? removedAround(d.run.view, parentId) : undefined;
  if (removed) return goingAway(removed.id);
  const own = typeof parentId === "string" ? ownInsertedAround(d, parentId, mode.actor) : undefined;
  if (own) {
    const inserted = plain(d, op);
    return inserted.ok ? markNewIn(d, block.id as BlockId, own) : inserted;
  }
  if (typeof block.type === "string" && isTableStructureType(block.type) && block.type !== "table") return suggestionUnsupported("changing the structure of a table");
  return plain(d, { ...op, block: { ...(block as unknown as Block), suggestion: blockSuggestionOf(mode, "insert") } });
}

/** The id of the suggestion that text inserted at `offset` joins, if any. */
function joinedSuggestion(mode: SuggestionMode, content: readonly Inline[], blockId: BlockId, offset: number): string | undefined {
  const run = mode.run;
  if (run && run.blockId === blockId && run.offset === offset) return run.suggestion;
  if (offset === 0) return undefined;
  const after = ownInsertionIds(inlineAt(content, offset), mode.actor);
  return ownInsertionIds(inlineAt(content, offset - 1), mode.actor).find((id) => after.includes(id));
}

function isMarkList(value: unknown): boolean {
  return value === undefined || Array.isArray(value);
}

function suggestInsertion(d: Draft, mode: SuggestionMode, op: Extract<Operation, { type: "insert_inline" }>): Result {
  const target = typeof op.blockId === "string" ? blockOf(d.run.view, op.blockId) : undefined;
  const content = target?.content;
  // Whatever the edit lacks to be a suggestion is reported by the plain apply.
  if (!content || !Number.isInteger(op.offset) || !Array.isArray(op.inlines) || op.inlines.length === 0 || !op.inlines.every((inline: Inline) => isPlainObject(inline) && isMarkList(inline.marks))) return plain(d, op);
  const removed = removedAround(d.run.view, op.blockId);
  if (removed) return goingAway(removed.id);
  if (ownInsertedAround(d, op.blockId, mode.actor)) {
    // Text in an own new block is new with it: no mark of its own, and none brought in.
    mode.run = null;
    return plain(d, { ...op, inlines: op.inlines.map((inline: Inline) => withMarks(inline, withoutSuggestionMarks(inline.marks ?? []))) });
  }
  const id = joinedSuggestion(mode, content, op.blockId, op.offset) ?? newSuggestionId();
  const mark: Mark = { type: INSERTION_MARK, attrs: { suggestion: id, author: authorOf(mode.actor) } };
  // Inserted text never brings suggestion marks of its own: it would forge another suggestion or author.
  const inlines = op.inlines.map((inline: Inline) => withMarks(inline, [...withoutSuggestionMarks(inline.marks ?? []), mark]));
  const result = plain(d, { ...op, inlines });
  if (result.ok) mode.run = { suggestion: id, blockId: op.blockId, offset: op.offset + contentLength(op.inlines), isInsertion: true };
  return result;
}

type PieceKind = "remove" | "mark" | "skip";

interface Piece {
  from: number;
  to: number;
  kind: PieceKind;
  /** For "remove": the own insertion the text belongs to. */
  insertion?: string;
}

/** The part of [from, to) in each kind of treatment, in order (`content` starts at offset `at`), with neighbours of one kind joined. In an own new block (`isNew`) everything known goes for real, but for what someone else suggested there. */
function piecesOf(content: readonly Inline[], from: number, to: number, actor: Actor, isKnownAtom: (type: string) => boolean, isNew: boolean, at = 0): Piece[] {
  const pieces: Piece[] = [];
  let pos = at;
  for (const inline of content) {
    const start = pos;
    pos += inlineLength(inline);
    if (pos <= from) continue;
    if (start >= to) break;
    const own = ownInsertionIds(inline, actor);
    // An inline atom the schema doesn't know is never struck or removed.
    const isOwn = (isNew || own.length > 0) && !inline.marks?.some((mark) => isOthersInsertion(mark, actor));
    const kind: PieceKind = !isTextRun(inline) && !isKnownAtom(inline.type) ? "skip" : isOwn ? "remove" : isStruck(inline) ? "skip" : "mark";
    const piece: Piece = { from: Math.max(from, start), to: Math.min(to, pos), kind, ...(kind === "remove" && own.length > 0 ? { insertion: own[0]! } : {}) };
    const last = pieces[pieces.length - 1];
    if (last && last.kind === kind && last.to === piece.from) {
      last.to = piece.to;
      if (piece.insertion !== undefined) last.insertion = piece.insertion;
    } else pieces.push(piece);
  }
  return pieces;
}

/** Most separate stretches (own insertions, struck text, plain text) one removal handles in a block: each is its own edit. */
export const MAX_REMOVAL_PIECES = 5000;

/**
 * Most edits times runs that one removal, accept or reject may cost in a block. An edit costs a little for
 * every run in its block, which only shows in a block of many thousand runs.
 */
export const MAX_BLOCK_WORK = 50_000_000;

/** Most blocks of the actor's own suggested splits one removal takes back. */
const MAX_SPLITS_TAKEN_BACK = 1000;

/** Notes a stretch of text that was just struck or taken out, for a change that puts it in elsewhere. `start` is where it is in what the latest op struck or took. */
function noteLeaving(d: Draft, mode: SuggestionMode, blockId: BlockId, content: { readonly inlines: readonly Inline[]; readonly start: number }, { from, to }: TextRange, start: number, isTakenOut: boolean): void {
  if (!mode.leaving) return;
  const text = contentText(sliceContent(content.inlines, from - content.start, to - content.start));
  mode.leaving.push({ blockId, offset: from, text, takenBy: { op: d.run.applied.length - 1, start }, isTakenOut });
}

/** Notes the text of a block that was just suggested for removal, or removed, but not what was struck before. */
function noteLeavingBlock(d: Draft, mode: SuggestionMode, root: Block, isTakenOut: boolean): void {
  if (!mode.leaving) return;
  const stack = [root];
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (next !== root && pendingSuggestion(next)?.kind === "remove") continue;
    let from = 0;
    for (const inline of next.content ?? []) {
      const to = from + inlineLength(inline);
      if (!isStruck(inline)) noteLeaving(d, mode, next.id, { inlines: [inline], start: from }, { from, to }, from, isTakenOut);
      from = to;
    }
    for (const child of next.children ?? []) stack.push(child);
  }
}

function suggestRemoval(d: Draft, mode: SuggestionMode, op: Extract<Operation, { type: "remove_inline" }>): Result {
  // Only looked at before the first edit, so many removals in one long block needn't copy or walk it each time.
  const target = typeof op.blockId === "string" ? peekBlock(d.run.view, op.blockId) : undefined;
  const content = target?.content;
  mode.removedCount = 0;
  if (!target || !content || !Number.isInteger(op.offset) || !Number.isInteger(op.length) || op.offset < 0 || op.length <= 0 || op.offset + op.length > lengthOf(d.run.view, target)) return plain(d, op);
  if (isRemovedBy(d.run.view, op.blockId, mode.actor)) {
    // Deleting inside a block the actor has suggested removing: it is going already.
    mode.run = null;
    return ok();
  }
  const end = op.offset + op.length;
  const across = inlinesAcross(d.run.view, target, op.offset, end);
  const pieces = piecesOf(across.inlines, op.offset, end, mode.actor, (type) => d.state.schema.atoms.has(type), ownInsertedAround(d, op.blockId, mode.actor) !== undefined, across.start);
  const edits = pieces.filter((piece) => piece.kind !== "skip").length;
  if (pieces.length > MAX_REMOVAL_PIECES || edits * content.length > MAX_BLOCK_WORK) {
    return fail("suggestion_unsupported", "The range holds too many separate stretches of suggested and plain text for a block this long to suggest removing at once.", "Delete a smaller range, or resolve some suggestions first.", { pieces: pieces.length, inlines: content.length });
  }
  let deletion: string | undefined;
  for (const piece of pieces) {
    if (piece.kind !== "mark") continue;
    if (deletion === undefined) deletion = mode.rangeDeletion ?? newSuggestionId();
    const marked = plain(d, { type: "add_mark", blockId: op.blockId, from: piece.from, to: piece.to, mark: { type: DELETION_MARK, attrs: { suggestion: deletion, author: authorOf(mode.actor) } } });
    if (!marked.ok) return marked;
    noteLeaving(d, mode, op.blockId, across, piece, 0, false);
  }
  // Right to left, so the offsets of the pieces still to remove stay valid.
  const removals = pieces.filter((piece) => piece.kind === "remove");
  let removed = 0;
  for (let i = removals.length - 1; i >= 0; i--) {
    const piece = removals[i]!;
    const result = plain(d, { type: "remove_inline", blockId: op.blockId, offset: piece.from, length: piece.to - piece.from });
    if (!result.ok) return result;
    noteLeaving(d, mode, op.blockId, across, piece, 0, true);
    removed += piece.to - piece.from;
  }
  mode.removedCount = removed;
  const cursor = end - removed;
  if (deletion !== undefined) mode.run = { suggestion: deletion, blockId: op.blockId, offset: cursor, isInsertion: false };
  else if (removals.length > 0) {
    const insertion = removals[removals.length - 1]!.insertion;
    mode.run = insertion !== undefined ? { suggestion: insertion, blockId: op.blockId, offset: cursor, isInsertion: true } : null;
  }
  return ok();
}

/**
 * `offset` moved over text that already has a deletion mark, in `direction` (-1 to the left, 1 to
 * the right), so Backspace and Delete go on to the next text instead of sticking on struck text.
 */
export function skipDeletedText(content: readonly Inline[], offset: number, direction: -1 | 1): number {
  let pos = 0;
  if (direction === -1) {
    let stretch = -1;
    for (const inline of content) {
      if (pos >= offset) break;
      const end = pos + inlineLength(inline);
      if (isStruck(inline)) {
        if (stretch < 0) stretch = pos;
      } else stretch = -1;
      if (end >= offset) return stretch < 0 ? offset : stretch;
      pos = end;
    }
    return offset;
  }
  let stretchEnd = -1;
  for (const inline of content) {
    const end = pos + inlineLength(inline);
    pos = end;
    if (end <= offset) continue;
    if (!isStruck(inline)) return stretchEnd < 0 ? offset : stretchEnd;
    stretchEnd = end;
  }
  return stretchEnd < 0 ? offset : stretchEnd;
}

/** The run to keep after a transaction made in suggestion mode: only typed text carries on to the next. */
export function runAfter(mode: SuggestionMode): SuggestionRun | null {
  return mode.run?.isInsertion ? mode.run : null;
}
