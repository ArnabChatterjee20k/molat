// Suggestion mode: an editor's own direct edits become suggestions (see review.ts for the marks).
//
//   insert_inline  -> the same insert, with an `insertion` mark by the editor's actor
//   remove_inline  -> `deletion` mark on the text; text inside the actor's own pending insertion is removed for real
//   replacing text -> both marks under one suggestion id (a removal, then an insert at the end of what it covered)
//   structure edits (split, join, block type, move, insert or remove a block) -> refused: `suggestion_unsupported`
//
// Which typed text joins one suggestion ("consecutive typing"): text inserted at the point where the
// previous edit of this actor ended, when nothing else changed the document since (any other
// transaction that changes it, a peer's included, ends the run), and text typed between two pieces
// of one of the actor's own pending insertions. Anything else starts a new suggestion.
import { createBlockId } from "./block-id.ts";
import { blockOf } from "./doc-index.ts";
import { contentLength, inlineAt, inlineLength, withMarks } from "./inline.ts";
import { isPlainObject } from "./json.ts";
import { isTextRun } from "./model.ts";
import type { Actor, Attrs, BlockId, Inline, Mark } from "./model.ts";
import type { Operation, Result } from "./operation.ts";
import { fail, ok } from "./result.ts";
import { DELETION_MARK, INSERTION_MARK, isSuggestionMark } from "./review.ts";
import { addOperation } from "./state.ts";
import type { Draft, SuggestionMode, SuggestionRun } from "./state.ts";

/**
 * Commands that stay direct in suggestion mode: undo and redo (never rewritten), and the ones that
 * resolve suggestions and comments instead of making text edits.
 */
export const directCommands: ReadonlySet<string> = new Set(["undo", "redo", "acceptSuggestion", "rejectSuggestion", "acceptSuggestions", "rejectSuggestions", "addComment", "removeComment"]);

/** A suggestion mode for one transaction by `actor`, carrying on from the typing run of the previous one. */
export function createSuggestionMode(actor: Actor, run: SuggestionRun | null): SuggestionMode {
  return { actor, run, removedCount: 0, rewrite: rewriteOperation };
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

function ownInsertionIds(inline: Inline | undefined, actor: Actor): string[] {
  const ids: string[] = [];
  for (const mark of inline?.marks ?? []) {
    const id = mark.attrs?.suggestion;
    if (isOwnInsertion(mark, actor) && typeof id === "string") ids.push(id);
  }
  return ids;
}

function isDeleted(inline: Inline): boolean {
  return (inline.marks ?? []).some((mark) => mark.type === DELETION_MARK);
}

function newSuggestionId(): string {
  return "s" + createBlockId();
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
    case "remove_mark":
      // Formatting stays a direct edit; it ends a run of typing.
      mode.run = null;
      return plain(d, op);
    default:
      return suggestionUnsupported(op.type === "set_block" ? "a change of block type" : op.type === "split_block" ? "splitting a block" : op.type === "merge_block" ? "joining blocks" : op.type === "move_block" ? "moving a block" : "adding or removing a block");
  }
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
  const id = joinedSuggestion(mode, content, op.blockId, op.offset) ?? newSuggestionId();
  const mark: Mark = { type: INSERTION_MARK, attrs: { suggestion: id, author: authorOf(mode.actor) } };
  // Inserted text never brings suggestion marks of its own: it would forge another suggestion or author.
  const inlines = op.inlines.map((inline: Inline) => withMarks(inline, [...(inline.marks ?? []).filter((m: Mark) => !isSuggestionMark(m.type)), mark]));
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

/** The part of [from, to) in each kind of treatment, in order, with neighbours of one kind joined. */
function piecesOf(content: readonly Inline[], from: number, to: number, actor: Actor, isKnownAtom: (type: string) => boolean): Piece[] {
  const pieces: Piece[] = [];
  let pos = 0;
  for (const inline of content) {
    const start = pos;
    pos += inlineLength(inline);
    if (pos <= from) continue;
    if (start >= to) break;
    const own = ownInsertionIds(inline, actor);
    // An inline atom the schema doesn't know is never struck or removed.
    const kind: PieceKind = !isTextRun(inline) && !isKnownAtom(inline.type) ? "skip" : own.length > 0 ? "remove" : isDeleted(inline) ? "skip" : "mark";
    const piece: Piece = { from: Math.max(from, start), to: Math.min(to, pos), kind, ...(kind === "remove" ? { insertion: own[0]! } : {}) };
    const last = pieces[pieces.length - 1];
    if (last && last.kind === kind && last.to === piece.from) {
      last.to = piece.to;
      if (piece.insertion !== undefined) last.insertion = piece.insertion;
    } else pieces.push(piece);
  }
  return pieces;
}

/** Most separate stretches (own insertions, struck text, plain text) one removal handles: each is its own edit. */
export const MAX_REMOVAL_PIECES = 1000;

function suggestRemoval(d: Draft, mode: SuggestionMode, op: Extract<Operation, { type: "remove_inline" }>): Result {
  const target = typeof op.blockId === "string" ? blockOf(d.run.view, op.blockId) : undefined;
  const content = target?.content;
  mode.removedCount = 0;
  if (!content || !Number.isInteger(op.offset) || !Number.isInteger(op.length) || op.offset < 0 || op.length <= 0 || op.offset + op.length > contentLength(content)) return plain(d, op);
  const pieces = piecesOf(content, op.offset, op.offset + op.length, mode.actor, (type) => d.state.schema.atoms.has(type));
  if (pieces.length > MAX_REMOVAL_PIECES) {
    return fail("suggestion_unsupported", `The range holds more than ${MAX_REMOVAL_PIECES} separate stretches of suggested and plain text, too many to suggest removing at once.`, "Delete a smaller range, or resolve some suggestions first.", { pieces: pieces.length });
  }
  let deletion: string | undefined;
  for (const piece of pieces) {
    if (piece.kind !== "mark") continue;
    if (deletion === undefined) deletion = newSuggestionId();
    const marked = plain(d, { type: "add_mark", blockId: op.blockId, from: piece.from, to: piece.to, mark: { type: DELETION_MARK, attrs: { suggestion: deletion, author: authorOf(mode.actor) } } });
    if (!marked.ok) return marked;
  }
  // Right to left, so the offsets of the pieces still to remove stay valid.
  const removals = pieces.filter((piece) => piece.kind === "remove");
  let removed = 0;
  for (let i = removals.length - 1; i >= 0; i--) {
    const piece = removals[i]!;
    const result = plain(d, { type: "remove_inline", blockId: op.blockId, offset: piece.from, length: piece.to - piece.from });
    if (!result.ok) return result;
    removed += piece.to - piece.from;
  }
  mode.removedCount = removed;
  const end = op.offset + op.length - removed;
  if (deletion !== undefined) mode.run = { suggestion: deletion, blockId: op.blockId, offset: end, isInsertion: false };
  else if (removals.length > 0) mode.run = { suggestion: removals[removals.length - 1]!.insertion!, blockId: op.blockId, offset: end, isInsertion: true };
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
      if (isDeleted(inline)) {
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
    if (!isDeleted(inline)) return stretchEnd < 0 ? offset : stretchEnd;
    stretchEnd = end;
  }
  return stretchEnd < 0 ? offset : stretchEnd;
}

/** The run to keep after a transaction made in suggestion mode: only typed text carries on to the next. */
export function runAfter(mode: SuggestionMode): SuggestionRun | null {
  return mode.run?.isInsertion ? mode.run : null;
}
